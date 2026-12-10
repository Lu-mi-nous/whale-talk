import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createPluginHost } from '../src/plugins/host.js';
import { actionStillMatches, decide, parseFrame } from '../plugins/arknights-coop/lib/game.js';
import { demoSteps, replay } from '../plugins/arknights-coop/lib/replay.js';
import { sceneFromText } from '../plugins/arknights-coop/lib/recognition.js';
import { createRestDeadline, expressBattleLimitMs, restBudgetMs } from '../plugins/arknights-coop/lib/practice-rules.js';
import {
  deployConfirmed,
  plannedOpeningBuy,
  purchaseConfirmed,
  readExpressPage,
  readTerrainHint,
  refreshConfirmed,
  sameCard,
  shopToggleConfirmed,
  upgradeConfirmed
} from '../plugins/arknights-coop/lib/express-ui.js';
import { fallbackOperator, matchOperatorName, OPERATORS } from '../plugins/arknights-coop/lib/operators.js';
import { createCalibrationStore, inspectFrame } from '../plugins/arknights-coop/lib/calibration.js';
import { createGameMemoryStore } from '../plugins/arknights-coop/lib/game-memory.js';
import { createMatchTracker, pickDeployTarget, planRestAction, planSpendRemainingCredits, promotionNote, promotionRewardTier, scoreShopCard } from '../plugins/arknights-coop/lib/strategy.js';
import { buildCandidates, createLlmAdvisor, extractJsonDecision } from '../plugins/arknights-coop/lib/llm-advisor.js';
import { parseAgentCommand, runAgentMatch, shouldUseVisionForTurn } from '../plugins/arknights-coop/lib/agent-loop.js';
import { createPrimitives } from '../plugins/arknights-coop/lib/primitives.js';
import {
  createPrtsCovenantCache,
  lookupPrtsOperator,
  parsePrtsCovenantWikitext,
  parsePrtsOperatorWikitext,
  parsePrtsProtocolTraits
} from '../plugins/arknights-coop/lib/prts-lookup.js';
import { describeStackOpportunity, formatCovenantHud, formatOperatorTraits, formatSynergyProgress, isOperatorBannedByCovenants, listBannedOperatorsFromCache } from '../plugins/arknights-coop/lib/stronghold-knowledge.js';
import { runExpressPractice } from '../plugins/arknights-coop/lib/express-practice.js';
import { runLocalPracticeSession } from '../plugins/arknights-coop/lib/local-practice-session.js';
import { evaluateBoard, formatSimulatorBrief, simulateTurnOptions, suggestPlacementForOperator } from '../plugins/arknights-coop/lib/simulator.js';
import { createStrongholdCatalog, extractBondFormula, mergePrtsIntoCatalog, resolveStageForMatch } from '../plugins/arknights-coop/lib/sp-catalog.js';
import { createExpressLivePublisher, createLiveSimStore } from '../plugins/arknights-coop/lib/live-sim-store.js';

let passed = 0;
async function check(name, action) {
  await action();
  passed++;
  console.log(`PASS ${name}`);
}

const capturedAt = Date.now();
const unit = { id: 'a', role: 'front', power: 65 };
const frame = parseFrame({
  matchId: 'match', frameId: 1, capturedAt, round: 1, phase: 'rest',
  remainingMs: 10000, credits: 5, shop: [{ ...unit, slot: 1, cost: 3 }],
  bench: [], benchCapacity: 4, board: [{ id: 'f1', lane: 'front', unit: null }],
  level: 1, upgradeCost: null, refreshCost: 1, leaks: 0
});
const options = { now: capturedAt, route: 'line' };
const line = (text, x, y, width = 48, height = 24) => ({ text, words: [{ text, x, y, width, height }] });
const geometry = { width: 1920, height: 1080 };

await check('序列Ⅰ的干员特质保留触发、站位和精锐条件，旧缓存补齐后可离线查询', async () => {
  // A minimal MediaWiki fixture using the PRTS 参战干员 template's named fields.
  const wiki = [
    '{{卫戍协议/参战干员|干员=甲测试|原型=唯一原型(卫戍协议)|盟约1=坚守',
    '|特质类型=持续叠加|特质1=<进入休整期时>若身后有[[说明|友军]]，已激活的坚守层数{{color|#0098DC|+1}}（每回合至多3层）',
    '|特质2=<进入休整期时>若有友军则增加4层}}',
    '{{卫戍协议/参战干员|干员=乙测试|原型=重名原型|特质1=<售出时>下回合额外得到资金}}',
    '{{卫戍协议/参战干员|干员=丙测试|原型=重名原型|特质1=<获得时>使奥术层数+2}}'
  ].join('\n');
  const traits = parsePrtsProtocolTraits(wiki);
  assert.equal(traits.甲测试.base, '【进入休整期时】若身后有友军，已激活的坚守层数+1（每回合至多3层）');
  assert.match(traits.甲测试.elite, /增加4层/);
  assert.deepEqual(traits.唯一原型, traits.甲测试);
  assert.equal(traits.重名原型, undefined);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ark-traits-'));
  const file = path.join(folder, 'covenants.json');
  try {
    fs.writeFileSync(file, JSON.stringify({
      __version: 1, updatedAt: Date.now(), covenants: {}, operatorCovenants: {}
    }));
    const cache = createPrtsCovenantCache({ file });
    await cache.sync({ fetchImpl: async url => ({
      ok: true, json: async () => ({
        query: { pages: [{ revisions: [{ slots: { main: {
          content: new URL(url).searchParams.get('titles')?.includes('规程') ? wiki : wiki.replaceAll('甲测试', '旧赛季甲')
        } } }] }] }
      })
    }) });
    const reopened = createPrtsCovenantCache({ file });
    assert.equal(reopened.lookupOperatorTrait('旧赛季甲'), null);
    assert.deepEqual(reopened.lookupOperatorTrait('唯一原型'), traits.甲测试);
    await reopened.sync({ force: true, fetchImpl: async () => ({ ok: false }) });
    const inspected = await createPrimitives({
      control: {}, covenantCache: reopened, prtsLookup: () => assert.fail('已有卫戍图鉴时无需查询常规干员页')
    }).execute('inspect_operator', { name: '甲测试' });
    assert.equal(inspected.source, 'prts-protocol');
    assert.equal(inspected.operator.protocolTrait.base, traits.甲测试.base);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(folder);
  }
});

await check('购买和部署询问使用各干员的卫戍特质，当前详情优先于过往记忆', async () => {
  const operator = { id: 'test', name: '甲测试', role: 'front', cost: 2, slot: 1, factions: ['坚守'] };
  const trait = {
    name: operator.name, base: '【进入休整期时】若身后一格有友军，使已激活的坚守层数+2（每轮最多2层）',
    elite: '【进入休整期时】满足条件时层数+4（每轮最多4层）', type: '持续叠加', covenants: ['坚守']
  };
  const covenantCache = { lookupOperatorTrait: name => name === operator.name ? trait : null };
  const view = { phase: 'rest', mode: 'express', round: 4, hp: 20, places: 2, credits: 0,
    covenants: [{ name: '坚守', active: true, stacks: 20 }] };
  const tracker = createMatchTracker();
  const candidates = buildCandidates({ ...view, open: true, credits: 2, shop: [operator] }, tracker, { covenantCache });
  assert.match(candidates.find(a => a.id === 'buy:1').traitSummary, /身后一格.*每轮最多2层.*精锐.*最多4层/);
  const current = formatOperatorTraits(operator, {
    covenantCache, liveDetail: '特质 持续叠加 休整期结束时使已激活的坚守层数+1',
    rememberedDetail: '[PRTS] 近战职业资料'
  });
  assert.match(current, /^当前实机特质.*结束时.*图鉴.*进入休整期时/);
  assert.doesNotMatch(current, /职业资料/);

  const deployed = buildCandidates({ ...view, open: false, occupiedBenchSlots: [1] }, tracker, {
    covenantCache,
    calibration: {
      collapseShopBeforeDeploy: true,
      benchSlots: [{ slot: 1, x: 1104, y: 895 }],
      boardTiles: [
        { id: 'first', lane: 'front', x: 705, y: 650 },
        { id: 'second', lane: 'front', x: 800, y: 651 }
      ]
    },
    benchUnits: new Map([[1, operator]])
  });
  let prompt = '';
  const advisor = createLlmAdvisor({ fetchImpl: async (_url, request) => {
    prompt = JSON.parse(request.body).messages.map(message => message.content).join('\n');
    return {
      ok: true, json: async () => ({ choices: [{ message: { content: '{"actionId":"deploy:1:first","plan":"留邻位","reason":"身后有友军"}' } }] })
    };
  } });
  const result = await advisor.decide({ view, tracker, remainingMs: 35_000, candidates: deployed });
  assert.equal(result?.actionId, 'deploy:1:first');
  assert.match(prompt, /甲测试.*身后一格.*每轮最多2层/);
  assert.equal(prompt.match(/每轮最多2层/g)?.length, 1);
});

await check('一次本机会话可停止当前试跑并继续执行下一条命令', async () => {
  const input = new PassThrough();
  const events = new EventEmitter();
  const commands = [];
  const errors = [];
  const session = runLocalPracticeSession({
    input,
    announce: message => { if (message.startsWith('会话空闲')) events.emit('idle'); },
    reportError: error => errors.push(error),
    async execute(words, signal) {
      commands.push(words);
      if (words[0] === 'play-express') {
        events.emit('started');
        await once(signal, 'abort');
        signal.throwIfAborted();
      }
    }
  });
  const started = once(events, 'started');
  input.write('play-express --no-llm\n');
  await started;
  const stopped = once(events, 'idle');
  input.write('stop\n');
  await stopped;
  const inspected = once(events, 'idle');
  input.write('inspect\n');
  await inspected;
  input.end('quit\n');
  await session;
  assert.deepEqual(commands, [['play-express', '--no-llm'], ['inspect']]);
  assert.deepEqual(errors, ['试跑已停止']);
});

await check('休整人数与刷新标签分行时仍可准备，压暗购买页可确认青枳', () => {
  const lines = [
    line('准备就绪', 1740, 160), line('剩余可放置角色：', 1680, 575),
    line('刷新', 1798, 676), line('2', 1884, 577, 14), line('收起', 1750, 989)
  ];
  const crops = { round: '5', money: '10', mode: '极邈模', cost2: '3' };
  const view = readExpressPage(geometry, { lines, crops });
  assert.equal(view.places, 2);
  assert.equal(view.canReady, true);
  assert.equal(readExpressPage(geometry, { lines: lines.slice(2), crops }), null);
  const selected = readExpressPage(geometry, {
    crops, lines: [...lines, line('青枳', 40, 280), line('攻击364', 36, 370), line('防御322', 36, 395), line('确认购买', 966, 997)]
  });
  assert.equal(selected.canReady, false);
  assert.equal(selected.confirmation.id, 'poncirus');
  assert.equal(selected.confirmation.slot, 2);
  assert.equal(selected.confirmation.cost, 3);
  assert.equal(matchOperatorName('勿青枳').id, 'poncirus');
});

await check('居中的盟约栏读取不同位置的真实层数，持有数与叠层条件分开提供给模型', () => {
  const view = readExpressPage(geometry, {
    lines: [
      line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：', 1680, 690),
      line('展开', 1750, 989), { ...line('不屈', 696, 175), colorPct: 63 },
      { ...line('奥术', 1056, 175), colorPct: 11 }, line('16', 708, 151, 24, 18)
    ],
    crops: { round: '7', money: '11', hp: '12', placesClosed: '1', stack8: '0' }
  });
  assert.equal(view.places, 1);
  assert.equal(view.hp, 12);
  assert.deepEqual(view.covenants.map(({ name, active, stacks }) => ({ name, active, stacks })), [
    { name: '不屈', active: true, stacks: 16 }, { name: '奥术', active: false, stacks: 0 }
  ]);
  assert.match(formatCovenantHud(view.covenants), /不屈\(已激活,16层\)/);
  assert.match(formatCovenantHud([{ name: '不屈', active: null, stacks: null }]), /激活状态未知,层数未知/);
  assert.match(describeStackOpportunity('休整期结束时使已激活的不屈层数+2', view.covenants), /休整期结束时.*关联已激活不屈/);
  assert.equal(describeStackOpportunity('战斗中使不屈层数减少1', view.covenants), '');
});

await check('极速模拟中断的实际结算文案和最高层数可识别', () => {
  const lines = [
    line('极速模拟', 317, 237), line('模拟中断', 249, 297), line('通过回合', 182, 415),
    line('返回主页', 1618, 970), line('40', 1745, 796, 52)
  ];
  const result = readExpressPage(geometry, { lines, crops: { cleared: '8' } });
  assert.equal(result.phase, 'result');
  assert.equal(result.result, 'loss');
  assert.equal(result.roundsCleared, 8);
  assert.equal(result.peakStacks, 40);
  assert.equal(readExpressPage(geometry, { lines: lines.slice(0, 2), crops: {} }), null);
});

await check('第 9 回合仍在作战时延长观察，只准备一次并读取超时后的结算', async () => {
  let clock = 8_000_000;
  let frameId = 0;
  let battleStarted = null;
  const actions = [];
  const statuses = [];
  const result = await runExpressPractice({
    mode: 'play-express', readyEarly: true, restSeconds: 70, prtsLookup: null,
    now: () => clock, pause: async ms => { clock += ms; },
    control: {
      capture: async () => ({ ...geometry, capturedAt: clock, frameId: ++frameId, jpeg: 'mock' }),
      async apply(_frame, action) { actions.push(action.from); battleStarted = clock; }
    },
    reader: {
      async read() {
        if (battleStarted === null) {
          return { lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
            line('剩余可放置角色：2', 1680, 575), line('收起', 1740, 995)], crops: { round: '9', money: '0' } };
        }
        if (clock - battleStarted < 180_000) {
          return { lines: [line('极速模拟', 220, 42), line('24 / 25', 733, 36, 83, 20)], crops: {} };
        }
        return { lines: [line('极速模拟', 220, 42), line('模拟中断', 270, 320),
          line('通过回合', 200, 433), line('返回主页', 1630, 980)], crops: { cleared: '8' } };
      }
    },
    onStatus: status => statuses.push(status)
  });
  assert.deepEqual(actions, [{ x: 1802, y: 172 }]);
  assert.equal(statuses.filter(status => status.action === 'battle-extension').length, 1);
  assert.deepEqual([result.result, result.status, result.roundsCleared], ['match-completed', 'loss', 8]);
});

await check('前台部署检查连续拒绝时改试备用格，实机阵容已就绪便继续到结算', async () => {
  let clock = 4_000_000;
  let frameId = 0;
  let prepared = false;
  const targets = [];
  const statuses = [];
  const result = await runExpressPractice({
    mode: 'play-express',
    restSeconds: 70,
    readyEarly: true,
    prtsLookup: null,
    now: () => clock,
    pause: async ms => { clock += ms; },
    calibration: {
      collapseShopBeforeDeploy: true,
      benchSlots: [{ slot: 4, x: 1104, y: 895 }],
      boardTiles: [
        { id: 'first', lane: 'front', x: 705, y: 650, priority: 100 },
        { id: 'alternate', lane: 'front', x: 800, y: 651, priority: 90 }
      ]
    },
    control: {
      async capture() { return { ...geometry, frameId: ++frameId, capturedAt: clock, jpeg: 'mock' }; },
      async apply(_frame, action) {
        if (action.face) {
          targets.push(action.to.x);
          throw Object.assign(new Error('点击区域或窗口已经变化'), { code: 'window-changed' });
        }
        if (action.from.x === 1802) prepared = true;
      }
    },
    reader: {
      async read() {
        return prepared ? { lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} } : {
          lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：1', 1680, 690), line('展开', 1750, 989)],
          crops: { round: '5', money: '0' }, probes: { bench_4: 40 }
        };
      }
    },
    onStatus: status => statuses.push(status)
  });
  assert.deepEqual(targets, [705, 705, 800, 800]);
  assert.ok(statuses.some(status => status.action === 'keep-lineup'));
  assert.equal(result.status, 'win');
});

await check('极速模拟花掉本轮最后一枚金币，并优先从展开时可见的整备位补空位', () => {
  const tracker = createMatchTracker();
  const view = {
    phase: 'rest', mode: 'express', round: 4, open: true, credits: 1, places: 0, shop: [], canReady: true,
    refreshCost: 1, refreshPoint: { x: 1805, y: 688 }, readyPoint: { x: 1802, y: 172 },
    toggleShopPoint: { x: 1766, y: 1005 }
  };
  const opts = { readyEarly: true };
  assert.deepEqual(buildCandidates(view, tracker, opts).map(c => c.id), ['refresh']);
  assert.equal(planRestAction(view, tracker, opts).type, 'refresh');
  assert.equal(planRestAction({ ...view, open: false }, tracker, opts).targetOpen, true);
  assert.equal(planRestAction({ ...view, credits: 0 }, tracker, opts).type, 'ready');

  const calibration = {
    collapseShopBeforeDeploy: true,
    benchSlots: [{ slot: 1, x: 1528, y: 885 }],
    boardTiles: [{ id: 'closed', x: 705, y: 650, lane: 'front' }],
    openShop: {
      benchSlots: [{ slot: 1, x: 1388, y: 684 }],
      boardTiles: [
        { id: 'open', x: 1225, y: 511, lane: 'front', priority: 60 },
        { id: 'wall', x: 990, y: 410, lane: 'front', priority: 60, blocksGround: true, meleeOnly: true },
        { id: 'occupied-wall', x: 900, y: 410, lane: 'front', priority: 100, blocksGround: true, deployable: false }
      ]
    }
  };
  const ferry = { id: 'ferryman', name: '摆渡人', cost: 2, role: 'front' };
  const recruitFirst = {
    ...view, credits: 3, places: 1, shop: [{ ...ferry, slot: 1 }],
    upgradeCost: 3, upgradePoint: { x: 339, y: 982 }
  };
  assert.equal(buildCandidates(recruitFirst, tracker, opts).some(c => c.id === 'upgrade'), false);
  assert.equal(planRestAction(recruitFirst, tracker, opts).type, 'buy');
  tracker.recordBuy(ferry, view.round);
  const emptySlot = { ...view, credits: 0, places: 1, occupiedBenchSlots: [1] };
  const deploymentOpts = { ...opts, calibration };
  assert.deepEqual(buildCandidates(emptySlot, tracker, deploymentOpts).map(c => c.id), ['deploy:1:open', 'deploy:1:wall']);
  assert.deepEqual(planRestAction(emptySlot, tracker, deploymentOpts).from, { x: 1388, y: 684 });
  const ranged = new Map([[1, { id: 'indigo', name: '深靛', role: 'damage' }]]);
  assert.deepEqual(buildCandidates(emptySlot, tracker, { ...deploymentOpts, benchUnits: ranged }).map(c => c.id), ['deploy:1:open']);
  const fallbackOpts = { ...deploymentOpts, skippedTiles: new Set(['open', 'wall']) };
  assert.deepEqual(buildCandidates(emptySlot, tracker, fallbackOpts).map(c => c.id), ['close-shop']);
});

await check('极速与同盟都花完本轮余额，刷新次数用完仍可扣最后一金', () => {
  for (const mode of ['express', 'alliance']) {
    const tracker = createMatchTracker();
    tracker.recordRefresh(4);
    tracker.recordRefresh(4);
    const view = {
      phase: 'rest', mode, round: 4, open: true, credits: 1, places: 0, shop: [], canReady: true,
      refreshCost: 1, refreshPoint: { x: 1805, y: 688 }, readyPoint: { x: 1802, y: 172 }, toggleShopPoint: { x: 1766, y: 1005 }
    };
    const opts = { readyEarly: true, now: 8000, deadline: 10_000 };
    assert.equal(planRestAction(view, tracker, opts).type, 'refresh');
    assert.equal(planRestAction(view, tracker, { readyEarly: true }).type, 'refresh');
    assert.equal(planRestAction({ ...view, credits: null }, tracker, opts), null);
    assert.equal(planRestAction({ ...view, refreshPoint: null }, tracker, opts), null);
    assert.deepEqual(buildCandidates(view, tracker, opts), []);
    assert.deepEqual(buildCandidates({ ...view, credits: null }, tracker, opts), []);
    assert.deepEqual(buildCandidates({ ...view, credits: 0 }, tracker, opts).map(c => c.id), ['ready']);
  }
});

await check('满级商店识别左侧两张牌，免费刷新消耗后可用付费刷新清零', () => {
  const shop = readExpressPage(geometry, {
    lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：2', 1680, 575),
      line('已满级', 48, 974, 99), line('歌利亚头盔', 241, 1001), line('黑键', 480, 1001),
      line('FREE)(I', 1740, 634, 101), line('刷新', 1792, 676), line('收起', 1740, 990)],
    crops: { round: '9', money: '2', refresh: '1', costLeft2: '2', costLeft1: '3' }
  });
  assert.equal(shop.shopLevel, 6);
  assert.equal(shop.upgradePoint, null);
  assert.equal(shop.refreshCost, 0);
  assert.deepEqual(shop.shop.map(card => [card.slot, card.name, card.cost]), [[1, '歌利亚头盔', 2], [2, '黑键', 3]]);
  assert.equal(planSpendRemainingCredits(shop).card?.cost, 2);

  const unableToBuy = { ...shop, credits: 1 };
  assert.equal(planSpendRemainingCredits(unableToBuy, { remainingMs: 5500 }).cost, 0);
  const next = { ...unableToBuy, refreshCost: 1 };
  assert.equal(refreshConfirmed(unableToBuy, next), true);
  assert.equal(planSpendRemainingCredits(next, { remainingMs: 2400 }).cost, 1);
  assert.equal(planSpendRemainingCredits({ ...next, credits: 0 }), null);
});

await check('规则执行器取消含余额的准备弹窗，超过操作上限仍可刷新到零再开战', async () => {
  let clock = 300_000;
  let frameId = 0;
  let credits = 18;
  let phase = 'dialog';
  const clicks = [];
  const result = await runExpressPractice({
    mode: 'play-express', restSeconds: 70, readyEarly: true, prtsLookup: null,
    now: () => clock, pause: async ms => { clock += ms; },
    control: {
      capture: async () => ({ ...geometry, frameId: ++frameId, capturedAt: clock, jpeg: 'mock' }),
      async apply(_frame, { from }) {
        if (phase === 'dialog') {
          assert.ok(from.x < 960, '尚有余额时应点取消');
          clicks.push('cancel');
          phase = 'rest';
        } else if (from.y >= 640 && from.y <= 720) {
          assert.ok(credits > 0);
          credits--;
          clicks.push('refresh');
        } else {
          assert.equal(from.y, 172);
          assert.equal(credits, 0);
          clicks.push('ready');
          phase = 'result';
        }
      }
    },
    reader: {
      async read() {
        if (phase === 'dialog') return {
          lines: [line('确认准备吗？', 880, 410), line('当前尚有未使用的剩余资金与指令，确认进入战斗吗？', 620, 465),
            line('取消', 460, 675), line('确认', 1420, 675)], crops: {}
        };
        if (phase === 'result') return { lines: [line('极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} };
        return { lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：2', 1680, 575),
          line('收起', 1740, 990), line('刷新', 1780, 676)], crops: { round: '2', money: String(credits), refresh: '1' } };
      }
    }
  });
  assert.equal(result.result, 'match-completed');
  assert.deepEqual(clicks, ['cancel', ...Array(18).fill('refresh'), 'ready']);
});

await check('模型要求带余额准备时执行器先清零，禁止普通点击绕过检查', async () => {
  let clock = 4_000_000;
  let frameId = 0;
  let credits = 1;
  let finished = false;
  const clicks = [];
  const statuses = [];
  const control = {
    capture: async () => ({ ...geometry, frameId: ++frameId, capturedAt: clock, jpeg: 'mock' }),
    async apply(_frame, { from }) {
      if (from.y >= 640 && from.y <= 720) {
        assert.equal(credits, 1);
        credits = 0;
        clicks.push('refresh');
      } else {
        assert.equal(from.y, 172);
        assert.equal(credits, 0);
        finished = true;
        clicks.push('ready');
      }
    }
  };
  const primitives = createPrimitives({ control, observe: async () => ({ view: { phase: 'rest', canReady: true, credits } }) });
  await assert.rejects(primitives.execute('click', { x: 1802, y: 172 }), /使用 ready/);
  const dialog = { phase: 'confirm-dialog', unspentCredits: true };
  const pending = createPrimitives({ control, observe: async () => ({ view: dialog }) });
  assert.equal((await pending.execute('click', { x: 1440, y: 675 })).ok, false);
  assert.deepEqual(clicks, []);

  const result = await runAgentMatch({
    maxSteps: 8, useVision: false, restSeconds: 30, prtsLookup: null, control,
    now: () => clock, pause: async ms => { clock += ms; },
    reader: {
      async read() {
        if (finished) return { lines: [line('同盟模拟', 220, 42), line('行动成功', 880, 320)], crops: {} };
        return { lines: [line('同盟模拟', 220, 42), line('00:25', 940, 42), line('准备就绪', 1740, 160),
          line('剩余可放置角色：2', 1680, 575), line('收起', 1740, 990), line('刷新', 1780, 676)],
        crops: { round: '2', money: String(credits), refresh: '1' } };
      }
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"tool":"ready","args":{}}' } }] }) }),
    onStatus: status => statuses.push(status)
  });
  assert.equal(result.result, 'match-completed');
  assert.match(statuses.find(status => status.toolResult?.tool === 'ready' && !status.toolResult.ok)?.toolResult.error ?? '', /还有 1 金币/);
  assert.deepEqual(clicks, ['refresh', 'ready']);
});

await check('到达休整时限且资金有余额或无法读取时停手', async () => {
  for (const money of ['1', undefined]) {
    let clock = 500_000;
    let frameId = 0;
    const result = await runExpressPractice({
      mode: 'play-express', restSeconds: 10, readyEarly: true, prtsLookup: null,
      now: () => clock, pause: async ms => { clock += ms; },
      control: {
        capture: async () => ({ ...geometry, frameId: ++frameId, capturedAt: clock, jpeg: 'mock' }),
        apply: async () => assert.fail('金币未确认归零时不可点击准备')
      },
      reader: { read: async () => ({
        lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
          line('剩余可放置角色：2', 1680, 575), line('收起', 1740, 990)],
        crops: { round: '2', money }
      }) }
    });
    assert.equal(result.result, 'stopped');
    assert.match(result.reason, money ? /时限已到.*还有 1 金币/ : /时限已到.*确认本回合金币归零/);
  }
});

await check('长按地块读取真实右上角提示，右上角按钮和按压前的文字不算地块说明', async () => {
  const rest = { phase: 'rest', open: true };
  const point = { x: 994, y: 407 };
  const captured = { ...geometry, frameId: 1, capturedAt, jpeg: 'frame' };
  const held = { ...captured, frameId: 2, jpeg: 'held' };
  const screenshotLines = [line('准备就绪', 1740, 160), line('查看', 1710, 350)];
  const tooltip = line('本格提高技力回复', 1650, 247, 160);
  const before = readTerrainHint(geometry, { lines: screenshotLines });
  assert.equal(before, '');
  const result = await createPrimitives({
    control: {
      capture: async () => captured,
      apply: async (actual, action) => {
        assert.equal(actual, captured);
        assert.deepEqual(action, { from: point, holdMs: 750 });
        return held;
      }
    },
    observe: async ({ captured: frame }) => ({
      frame: frame ?? captured, view: rest,
      terrainHint: readTerrainHint(geometry, { lines: frame === held ? [...screenshotLines, tooltip] : screenshotLines })
    })
  }).execute('inspect_tile', point);
  assert.equal(result.ok, true);
  assert.equal(result.text, '本格提高技力回复');
});

await check('购买预览失去识别时沿用本轮时限并停手', async () => {
  let clock = 1_000_000;
  let frameId = 0;
  const actions = [];
  const ocr = {
    lines: [
      line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：8', 1680, 575),
      line('刷新', 1798, 676), line('收起', 1750, 989), line('慕斯', 1450, 1000)
    ],
    crops: { round: '1', money: '6', cost4: '2' }
  };
  const result = await runExpressPractice({
    mode: 'play-express',
    restSeconds: 10,
    prtsLookup: null,
    now: () => clock,
    pause: async ms => { clock += ms; },
    control: {
      async capture() { return { ...geometry, frameId: ++frameId, capturedAt: clock, jpeg: 'mock' }; },
      async apply(_frame, action) { actions.push(action); }
    },
    reader: {
      async read() { return actions.length ? { lines: [], crops: {} } : ocr; }
    }
  });
  assert.equal(result.result, 'stopped');
  assert.match(result.reason, /休整时限已到/);
  assert.equal(actions.length, 1);
});

await check('误选阻隔工事后关闭详情、换高台并开战', async () => {
  // The title and letter O in zero-valued attributes were observed in the round-3 PC capture.
  const rest = [
    line('极速模拟', 220, 42), line('休息一下', 917, 46), line('准备就绪', 1740, 160),
    line('剩余可放置角色：', 1670, 690), line('展开', 1750, 989)
  ];
  const terrain = [
    line('阻隔工事', 26, 284, 119), line('攻击 O', 25, 373), line('防御 O', 25, 398),
    line('阻挡 O', 25, 451)
  ];
  const crops = { round: '3', money: '0', placesClosed: '4' };
  const page = readExpressPage(geometry, { lines: [...rest, ...terrain], crops });
  assert.equal(page.terrainDetail, '阻隔工事');
  assert.equal(page.detailOperator, null);
  assert.equal(page.canReady, false);
  const tracker = createMatchTracker();
  tracker.recordBuy({ ...matchOperatorName('陨星'), cost: 2 }, 2);
  let clock = 1_000_000;
  let frameId = 0;
  let state = 0;
  const moves = [];
  const result = await runExpressPractice({
    mode: 'play-express',
    recovery: { round: 3, places: 4, tracker },
    readyEarly: true,
    prtsLookup: null,
    now: () => clock,
    pause: async ms => { clock += ms; },
    calibration: {
      benchSlots: [{ slot: 1, x: 1528, y: 885 }],
      boardTiles: [
        { id: 'bad', lane: 'back', x: 965, y: 765, priority: 100 },
        { id: 'alternate', lane: 'back', x: 1260, y: 765, priority: 90 }
      ]
    },
    control: {
      async capture() { return { ...geometry, frameId: ++frameId, capturedAt: clock += 80, jpeg: 'mock' }; },
      async apply(_frame, action) {
        moves.push(action.to?.x ?? action.from.x);
        if (action.to?.x === 965) state = 1;
        if (action.from.x === 1580) state = 0;
        if (action.to?.x === 1260) state = 2;
        if (action.from.x === 1802) state = 3;
      }
    },
    reader: {
      async read() {
        if (state === 3) return { lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} };
        return { lines: state === 1 ? [...rest, ...terrain] : rest, crops: { ...crops, placesClosed: state === 2 ? '3' : '4' } };
      }
    }
  });
  assert.deepEqual(moves, [965, 1580, 1260, 1802]);
  assert.equal(result.status, 'win');
});

await check('极隈只在实机回合、购买条和休整控件吻合时继续识别', () => {
  // Extracted from the saved round-8 PC preview, where the title OCR was 极隈.
  const lines = [
    line('夏栎', 28, 281), line('攻击366', 28, 372), line('防御143', 29, 397),
    line('确认购买', 1223, 991, 112), line('准备就绪', 1740, 160),
    line('剩余可放置角色：', 1670, 575), line('收起', 1740, 989), line('刷新', 1795, 676)
  ];
  const crops = { mode: '极隈', round: '8', cost3: '2', money: '11', placesOpen: '5' };
  const view = readExpressPage(geometry, { lines, crops });
  assert.equal(view.mode, 'express');
  assert.equal(view.confirmation?.name, '夏栎');
  assert.equal(view.confirmation?.cost, 2);
  assert.equal(view.canReady, false);
  assert.equal(readExpressPage(geometry, { lines: lines.slice(0, 3), crops }), null);
});

await check('极速视觉 Agent 丢弃超时的模型操作并用新画面点准备', async () => {
  let clock = 2_000_000;
  let frameId = 0;
  const actions = [];
  const result = await runAgentMatch({
    maxSteps: 4,
    useVision: false,
    restSeconds: 10,
    now: () => clock,
    pause: async ms => { clock += ms; },
    control: {
      async capture() { return { ...geometry, frameId: ++frameId, capturedAt: clock, jpeg: 'mock' }; },
      async apply(_frame, action) { actions.push(action); }
    },
    reader: {
      async read() {
        return actions.length
          ? { lines: [line('极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} }
          : {
            lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：2', 1680, 575)],
            crops: { round: '4', money: '0' }
          };
      }
    },
    fetchImpl: async () => {
      clock += 7200;
      return { ok: true, status: 200, json: async () => ({
        choices: [{ message: { content: '{"tool":"click","args":{"x":1000,"y":900}}' } }]
      }) };
    }
  });
  assert.equal(result.result, 'match-completed');
  assert.deepEqual(actions.map(action => action.from), [{ x: 1802, y: 172 }]);
});

await check('回放从选策略走到胜利，漏怪后切换到防守', async () => {
  const result = await replay();
  assert.equal(result.status, 'win');
  assert.equal(result.applied, 6);
  assert.deepEqual(result.actions, ['choose', 'buy', 'deploy', 'upgrade', 'ready', 'choose']);
  assert.match(result.statuses.find(x => x.phase === 'draft').summary, /稳住防线/);
});

await check('结果确认失败时停手，不重试同一动作', async () => {
  const result = await replay(demoSteps.map((step, i) => i === 1 ? { ...step, confirm: false } : step));
  assert.equal(result.status, 'stopped');
  assert.match(result.reason, /未确认/);
  assert.deepEqual(result.actions, ['choose']);
});

await check('拒绝过期、非休整和重复帧', () => {
  assert.equal(decide(frame, { ...options, now: capturedAt + 2000 }), null);
  assert.equal(decide({ ...frame, phase: 'battle' }, options), null);
  const action = decide(frame, options);
  assert.equal(action.type, 'buy');
  assert.equal(actionStillMatches(frame, action, frame, options), false);
  assert.equal(actionStillMatches(frame, action, { ...frame, frameId: 2 }, options), true);
});

await check('拒绝同槽换牌、价格变化、资金不足和跨阶段动作', () => {
  const action = decide(frame, options);
  const next = { ...frame, frameId: 2 };
  for (const change of [
    { shop: [{ ...next.shop[0], id: 'new' }] },
    { shop: [{ ...next.shop[0], cost: 2 }] },
    { credits: 1 },
    { phase: 'defense' },
    { round: 2 },
    { matchId: 'other' }
  ]) {
    assert.equal(actionStillMatches(frame, action, { ...next, ...change }, options), false);
  }
});

await check('在动作留量内收尾，来不及操作时等待', () => {
  assert.equal(decide({ ...frame, remainingMs: 2000 }, options), null);
  assert.equal(decide({ ...frame, credits: 0, remainingMs: 2000 }, options).type, 'ready');
  assert.equal(decide({ ...frame, remainingMs: 400 }, options), null);
  assert.throws(() => parseFrame({ ...frame, board: [frame.board[0], frame.board[0]] }), /目标不唯一/);
  assert.throws(() => parseFrame({ ...frame, result: 'win' }), /不一致/);
});

await check('入口识别要求同时命中联合模拟、房间和匹配入口', () => {
  assert.equal(sceneFromText('功勋兑换处 · 联 合 模 拟　同盟模拟 搜寻队友').scene, 'coop-lobby');
  assert.equal(sceneFromText('卫戍协议 个人模拟 极速模拟').scene, 'unknown');
  assert.equal(sceneFromText('同盟模拟 联合模拟 加入同盟').scene, 'unknown');
  assert.equal(sceneFromText('选择同盟方式　输入同盟密钥　加入同盟').scene, 'alliance-choice');
  assert.equal(sceneFromText('选择同盟方式　输入同盟密钥').scene, 'unknown');
});

await check('极速训练每个休整回合只开始一次时限，到期只做准备', () => {
  const deadlineFor = createRestDeadline(restBudgetMs());
  const deadline = deadlineFor(frame);
  assert.equal(deadline, capturedAt + 70_000);
  assert.equal(deadlineFor({ ...frame, capturedAt: capturedAt + 12_000 }), deadline);
  assert.equal(deadlineFor({ ...frame, phase: 'battle' }), null);
  assert.equal(deadlineFor({ ...frame, capturedAt: capturedAt + 71_000 }), deadline);
  assert.equal(decide({ ...frame, capturedAt: deadline - 600 }, { ...options, now: deadline - 600, restDeadline: deadline }), null);
  const fresh = { ...frame, credits: 0, capturedAt: deadline + 300 };
  assert.equal(decide(fresh, { ...options, now: fresh.capturedAt, restDeadline: deadline }).type, 'ready');
  assert.equal(decide(fresh, { ...options, now: fresh.capturedAt + 1800, restDeadline: deadline }), null);
  assert.equal(deadlineFor({ ...frame, round: 2, capturedAt: deadline + 75_000 }), deadline + 145_000);
  assert.equal(expressBattleLimitMs(9), 150_000);
  assert.throws(() => restBudgetMs(1), /10 到 300/);
});

await check('极速页面只对可确认的四栏商店输出招募位置和金额', () => {
  const lines = [
    line('极速模拟', 220, 42, 16), line('准备就绪', 1740, 160, 16),
    line('剩余可放置角色：', 1670, 575, 16), line('8', 1884, 577, 16), line('刷新', 1795, 676, 16),
    line('收起', 1740, 989, 16), line('夏栎', 960, 995, 16), line('慕斯', 1440, 995, 16)
  ];
  const crops = { round: '1', money: '6', cost2: '2', cost4: '2' };
  const view = readExpressPage(geometry, { lines, crops });
  assert.equal(view.round, 1);
  const card = plannedOpeningBuy(view);
  assert.equal(card.id, 'mousse');
  assert.equal(card.slot, 4);
  assert.equal(plannedOpeningBuy({ ...view, credits: null }), null);
  assert.equal(readExpressPage({ width: 1280, height: 720 }, { lines, crops }), null);
  assert.equal(readExpressPage(geometry, { lines: lines.slice(1), crops }), null);
  const pending = [...lines.slice(0, -1), line('确认购买', 1440, 995, 16)];
  assert.equal(readExpressPage(geometry, { lines: pending, crops }).confirmation, null);
  const modal = readExpressPage(geometry, { lines: [...pending, line('慕斯', 40, 280, 16)], crops });
  assert.equal(modal.confirmation.id, card.id);
  assert.equal(modal.confirmation.cost, card.cost);
  assert.equal(modal.confirmation.slot, card.slot);
  assert.equal(purchaseConfirmed(view, card, view), false);
  assert.equal(purchaseConfirmed(view, card, { ...modal, credits: 4 }), false);
  assert.equal(purchaseConfirmed(view, card, { ...view, credits: 4, shop: view.shop.slice(0, 1) }), true);
  assert.equal(purchaseConfirmed(view, card, { ...view, credits: 3, shop: view.shop.slice(0, 1) }), false);
});

await check('三合一同时计入场上和整备区，仅把初始干员作为材料', () => {
  const tracker = createMatchTracker();
  const mouse = { ...matchOperatorName('慕斯'), cost: 2 };
  tracker.recordBuy(mouse, 1);
  tracker.recordDeploy({ operator: mouse, tileId: 'lane', benchSlot: 1, round: 1 });
  tracker.recordBuy(mouse, 2);
  assert.match(promotionNote(mouse, tracker, 3), /2初始\/0精锐.*4阶/);
  assert.doesNotMatch(promotionNote({ ...mouse, elite: true }, tracker, 3), /三选一/);
  assert.deepEqual(tracker.recordBuy(mouse, 2), { promoted: true });
  assert.equal(tracker.pendingBenchCount(), 0);
  assert.equal(tracker.isTileUsed('lane'), true);
  assert.deepEqual(tracker.snapshot().owned.map(({ count, initial, elite }) => [count, initial, elite]), [[1, 0, 1]]);
  assert.equal(tracker.ownedCount(mouse.id), 1);
  tracker.recordBuy(mouse, 3);
  tracker.recordBuy({ ...mouse, cost: 0, free: true }, 3);
  assert.deepEqual(tracker.recordBuy(mouse, 4), { promoted: true });
  assert.equal(tracker.nextBenchUnit().elite, true);
  assert.equal(tracker.eliteCount(mouse.id), 2);
  assert.deepEqual([1, 2, 5, 6, null, 7].map(promotionRewardTier), [2, 3, 6, 6, null, null]);

  const saving = createMatchTracker();
  saving.recordBuy(mouse, 1);
  saving.recordBuy(mouse, 1);
  const shop = {
    phase: 'rest', round: 2, open: true, shop: [mouse], places: 7, shopLevel: 2,
    upgradeCost: 1, upgradePoint: { x: 582, y: 982 }, credits: 2
  };
  const budget = { now: 1000, deadline: 30_000 };
  assert.equal(planRestAction(shop, saving, budget).type, 'buy');
  assert.equal(planRestAction({ ...shop, credits: 4 }, saving, budget).type, 'upgrade');
  assert.equal(planRestAction({ ...shop, credits: 4, shopLevel: 6 }, saving, budget).type, 'buy');
});

await check('免费三选一优先于运营，必须验证余额与商店阶段变化', () => {
  // The rest HUD comes from the 1920×1080 PC layout. The reward labels and zero prices model the PRTS documented state.
  const base = [
    line('极速模拟', 220, 42, 75), line('准备就绪', 1740, 160, 94),
    line('剩余可放置角色：', 1670, 575, 168), line('7', 1878, 577, 16),
    line('刷新', 1795, 676, 44), line('收起', 1740, 989, 44),
    line('四月', 730, 995, 40), line('慕斯', 970, 995, 40)
  ];
  const crops = { round: '3', money: '6', cost1: '0', cost2: '0' };
  const reward = readExpressPage(geometry, { lines: [...base, line('免费招募', 835, 653, 92)], crops });
  assert.equal(reward.freeRecruit, true);
  assert.equal(reward.canReady, false);
  assert.deepEqual(reward.shop.map(({ cost, free }) => [cost, free]), [[0, true], [0, true]]);
  const tracker = createMatchTracker();
  const candidates = buildCandidates(reward, tracker, { readyEarly: true });
  assert.deepEqual(candidates.map(item => item.id), ['free-recruit:1', 'free-recruit:2']);
  const plan = planRestAction(reward, tracker, { now: 1000, deadline: 30_000 });
  assert.equal(plan.type, 'buy');
  assert.equal(plan.card.free, true);
  const normal = readExpressPage(geometry, { lines: base, crops: { ...crops, cost1: '0', cost2: '2' } });
  assert.equal(normal.freeRecruit, false);
  assert.equal(normal.shop.some(card => card.cost === 0), false);
  assert.equal(purchaseConfirmed(reward, reward.shop[0], reward), false);
  assert.equal(purchaseConfirmed(reward, reward.shop[0], { ...normal, credits: 5 }), false);
  assert.equal(purchaseConfirmed(reward, reward.shop[0], normal), true);
  assert.equal(refreshConfirmed({ ...normal, refreshCost: 0 }, normal), false);
  assert.equal(refreshConfirmed({ ...normal, refreshCost: 0, shop: [] }, normal), true);
  const withoutPrices = [...base, line('角峰', 1210, 995, 48)];
  const noPriceCrops = { round: '3', money: '6', refresh: '1' };
  assert.equal(readExpressPage(geometry, { lines: withoutPrices, crops: noPriceCrops }).freeRecruit, false);
  const inferred = readExpressPage(geometry, { lines: withoutPrices, crops: noPriceCrops }, null, { promotionRewardRound: 3 });
  assert.equal(inferred.freeRecruit, true);
  assert.deepEqual(inferred.shop.map(card => card.cost), [0, 0, 0]);
  const paid = readExpressPage(geometry, { lines: withoutPrices, crops: { ...noPriceCrops, cost3: '2' } }, null, { promotionRewardRound: 3 });
  assert.equal(paid.freeRecruit, false);
});

await check('极速实战循环付费三次、领取零费奖励并继续结算', async () => {
  // Reuses the PC shop coordinates. PRTS documents the temporary zero-price offer after a promotion.
  const positions = [730, 970, 1210, 1450];
  const hud = [
    line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
    line('剩余可放置角色：7', 1680, 575, 170), line('刷新', 1795, 676), line('收起', 1740, 989)
  ];
  function shop(credits, cards, extra = [], banner = []) {
    return {
      lines: [...hud, ...banner, ...cards.map(([slot, name]) => line(name, positions[slot - 1], 995)), ...extra],
      crops: {
        round: '1', money: String(credits), refresh: '1',
        ...Object.fromEntries(cards.map(([slot, , cost]) => ['cost' + slot, String(cost)]))
      }
    };
  }
  const banner = [line('精锐化', 920, 122), line('免费招募', 833, 663)];
  const screens = [
    shop(6, [[1, '慕斯', 2], [2, '慕斯', 2], [3, '慕斯', 2]]),
    shop(4, [[2, '慕斯', 2], [3, '慕斯', 2]]),
    shop(2, [[3, '慕斯', 2]]),
    shop(0, [[1, '角峰', 0], [2, '远山', 0], [3, '四月', 0]], [], banner),
    shop(0, [[2, '远山', 0], [3, '四月', 0]], [line('角峰', 40, 278), line('确认购买', 730, 995)], banner),
    shop(0, [[4, '夏栎', 2]]),
    { lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} }
  ];
  let idx = 0;
  let clock = 1_000_000;
  let frameId = 0;
  const statuses = [];
  const actions = [];
  const result = await runExpressPractice({
    control: {
      async capture() { return { ...geometry, frameId: ++frameId, capturedAt: clock += 75, jpeg: String(idx) }; },
      async apply(_frame, req) { actions.push(req.from); idx++; }
    },
    reader: { async read(jpeg) { return screens[Number(jpeg)]; } },
    advisor: {
      async decide({ candidates }) {
        const choice = candidates.find(c => c.id === 'free-recruit:1') ?? candidates.find(c => c.id.startsWith('buy:'));
        return choice ? { actionId: choice.id, strategyPlan: '先合成前排', elapsedMs: 1 } : null;
      }
    },
    readyEarly: true,
    now: () => clock,
    pause: async ms => { clock += ms; },
    onStatus: status => statuses.push(status)
  });
  assert.equal(result.result, 'match-completed');
  assert.equal(result.tracker.owned.find(unit => unit.name === '慕斯')?.elite, 1);
  assert.deepEqual(statuses.filter(s => s.action === 'promote').map(s => [s.operator, s.rewardVisible]), [['慕斯', true]]);
  assert.deepEqual(statuses.filter(s => s.action === 'free-recruit').map(s => [s.operator, s.credits]), [['角峰', 0]]);
  assert.equal(actions.length, 6);
});

await check('干员目录支持多阶、异格最长匹配与新干员安全兜底，拒绝歧义和界面词', () => {
  assert.ok(OPERATORS.length >= 100);
  assert.equal(matchOperatorName('维娜维多利亚')?.id, 'vinaVictoria');
  assert.equal(matchOperatorName('假日威龙陈')?.id, 'chenAlter');
  assert.equal(matchOperatorName('陈')?.id, 'chen');
  assert.equal(matchOperatorName('山0')?.id, 'mountain');
  assert.equal(matchOperatorName('远山'), null);
  assert.equal(fallbackOperator('远山', 3, '术师')?.name, '远山');
  assert.equal(matchOperatorName('缄默德克萨斯')?.id, 'texasAlter');
  assert.equal(matchOperatorName('慕斯角峰'), null);
  const custom = fallbackOperator('测试新干员', 4, '近卫 阻挡2');
  assert.equal(custom?.role, 'front');
  assert.equal(custom?.tier, 4);
  assert.equal(fallbackOperator('确认购买', 2), null);
  assert.equal(fallbackOperator('已售罄', 2), null);
});

await check('扩展界面解析读取升级/刷新按钮、同盟倒计时、策略三选一和胜负结算', () => {
  const restLines = [
    line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
    line('剩余可放置角色：7', 1680, 575), line('刷新', 1780, 676), line('升级', 500, 810),
    line('收起', 1740, 989), line('银灰', 740, 995), line('玛恩纳', 1460, 995)
  ];
  const view = readExpressPage(geometry, {
    lines: restLines,
    crops: { round: '3', money: '12', cost1: '5', cost4: '6', upgrade: '4', refresh: '2' }
  });
  assert.equal(view.upgradeCost, 4);
  assert.equal(view.refreshCost, 2);
  assert.ok(view.refreshPoint && view.upgradePoint && view.toggleShopPoint);
  assert.equal(view.shop.length, 2);
  assert.equal(view.canReady, true);

  assert.equal(upgradeConfirmed(view, { ...view, credits: 8, upgradeCost: 6 }), true);
  assert.equal(upgradeConfirmed(view, { ...view, credits: 8, upgradeCost: 4 }), true);
  assert.equal(upgradeConfirmed(view, { ...view, credits: 12, upgradeCost: 4 }), false);
  const freeUpgrade = readExpressPage(geometry, {
    lines: restLines, crops: { round: '3', money: '12', upgrade: '0', refresh: '2' }
  });
  const shiftedUpgrade = readExpressPage(geometry, {
    lines: restLines, crops: { round: '3', money: '12', upgradeLeft1: '1', refresh: '2' }
  });
  assert.deepEqual(shiftedUpgrade.upgradePoint, { x: 339, y: 982 });
  assert.equal(shiftedUpgrade.upgradeCost, 1);
  assert.equal(upgradeConfirmed(freeUpgrade, shiftedUpgrade), true);
  assert.equal(upgradeConfirmed(freeUpgrade, freeUpgrade), false);
  const numericRest = {
    lines: [], probes: { ready_button: 70 },
    crops: { mode: '极速模', round: '5', money: '8', placesClosed: '5' }
  };
  const closed = readExpressPage(geometry, numericRest);
  assert.deepEqual([closed.phase, closed.open, closed.places, closed.canReady], ['rest', false, 5, true]);
  assert.equal(readExpressPage(geometry, { ...numericRest, probes: { ready_button: 22 } }).phase, 'observing');
  assert.equal(readExpressPage(geometry, { ...numericRest, crops: { ...numericRest.crops, placesOpen: '3' } }).phase, 'observing');
  const hiddenTitle = { ...numericRest, crops: { ...numericRest.crops, mode: '' } };
  assert.equal(readExpressPage(geometry, hiddenTitle), null);
  assert.equal(readExpressPage(geometry, hiddenTitle, null, { modeHint: 'express' }).mode, 'express');
  assert.equal(readExpressPage(geometry, { ...hiddenTitle, probes: {} }, null, { modeHint: 'express' }), null);
  assert.equal(refreshConfirmed(view, { ...view, credits: 10, shop: [{ ...view.shop[0], id: 'shu' }] }), true);
  assert.equal(refreshConfirmed(view, { ...view, credits: 9, shop: [] }), false);
  assert.equal(deployConfirmed(view, { ...view, places: 6 }), true);
  assert.equal(deployConfirmed(view, { ...view, places: 7 }), false);
  assert.equal(shopToggleConfirmed(view, false, { ...view, open: false }), true);

  const allianceView = readExpressPage(geometry, {
    lines: [
      line('同盟模拟', 220, 42), line('01:05', 940, 42), line('准备就绪', 1740, 160),
      line('剩余可放置角色：6', 1680, 575), line('展开', 1740, 989)
    ],
    crops: { round: '2', money: '8' }
  });
  assert.equal(allianceView.mode, 'alliance');
  assert.equal(allianceView.remainingSeconds, 65);
  assert.equal(allianceView.open, false);
  assert.equal(allianceView.canReady, true);
  assert.ok(allianceView.toggleShopPoint);

  const strategyView = readExpressPage(geometry, {
    lines: [
      line('极速模拟', 220, 42), line('选择策略', 900, 120),
      line('后勤保障', 420, 480), line('铁壁防线', 920, 480), line('确认选择', 920, 860)
    ],
    crops: { round: '1' }
  });
  assert.equal(strategyView.phase, 'strategy');
  assert.equal(strategyView.options.length, 2);
  assert.ok(strategyView.confirmPoint);

  const winView = readExpressPage(geometry, {
    lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320), line('确认', 920, 880)],
    crops: {}
  });
  assert.equal(winView.phase, 'result');
  assert.equal(winView.result, 'win');
  assert.ok(winView.confirmPoint);

  const confirmDialog = readExpressPage(geometry, {
    lines: [
      line('确认准备吗？', 880, 410),
      line('当前尚有未使用的指令，确认不使用指令进入战斗吗？', 620, 465),
      line('本局不再提示', 880, 560),
      line('取消', 460, 675),
      line('确认', 1420, 675)
    ],
    crops: {}
  });
  assert.equal(confirmDialog.phase, 'confirm-dialog');
  assert.deepEqual(confirmDialog.confirmPoint, { x: 1444, y: 687 });
  assert.ok(confirmDialog.noPromptPoint);

  // 目录外新干员（带实机盟约标签）与疑似装备卡均保留可读，不卡死商店
  const unknownShop = readExpressPage(geometry, {
    lines: [
      line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
      line('剩余可放置角色：6', 1680, 575), line('冻结', 1580, 675), line('刷新', 1798, 676),
      line('雪祀之木', 720, 1005),
      line('谢拉格', 960, 965), line('未知新星', 960, 1005)
    ],
    crops: { round: '2', money: '6', cost1: '1', cost2: '3', upgrade: '1', refresh: '1' }
  });
  assert.equal(unknownShop.open, true);
  assert.equal(unknownShop.shop.length, 2);
  assert.equal(unknownShop.shop[0].maybeItem, true);
  assert.equal(unknownShop.shop[1].maybeItem, false);
  assert.deepEqual(unknownShop.shop[1].factions, ['谢拉格']);
  assert.match(formatSynergyProgress(new Map([['维多利亚', 2], ['精准', 2]])), /维多利亚:2张/);

  // 实机复现：点开干员详情页后背景变暗，mode 仅读到「极速」、剩余人数漏数字、左侧出现攻(击)/防(御)/抗/费用
  const dimmedDetail = readExpressPage(geometry, {
    lines: [
      line('剩 余 司 角 色 ：', 1668, 574),
      line('摆 渡 人', 120, 280),
      line('攻 击 544', 120, 420), line('防 御 258', 120, 460), line('抗 0', 120, 500), line('费 用 20', 120, 540)
    ],
    crops: { mode: '极速', round: '2', money: '7', cost1: '1', cost2: '2', cost3: '2', cost4: '2', refresh: '1' },
    probes: { bench_7: 60 }
  }, { benchSlots: [{ slot: 7, x: 628, y: 885 }] });
  assert.equal(dimmedDetail?.phase, 'rest');
  assert.equal(dimmedDetail?.open, true);
  assert.equal(dimmedDetail?.detailOpen, true);
  assert.equal(dimmedDetail?.detailOperator?.name, '摆渡人');
  assert.equal(dimmedDetail?.occupiedBenchSlots, null);
  assert.equal(dimmedDetail?.credits, 7);
  assert.equal(fallbackOperator('摆渡人0', 2)?.name, '摆渡人');
});

await check('模型决策层约束合法候选、支持 400 回退、拒绝幻觉动作并在超时/低余量回退规则', async () => {
  assert.equal(extractJsonDecision('```json\n{"actionId":"buy:4","plan":"维多利亚前排","reason":"补防线"}\n```')?.actionId, 'buy:4');
  assert.equal(extractJsonDecision('不是JSON'), null);

  const tracker = createMatchTracker();
  const cal = {
    collapseShopBeforeDeploy: true,
    benchSlots: [{ slot: 1, x: 1528, y: 885 }],
    boardTiles: [{ id: 'g_choke_1', lane: 'front', x: 810, y: 625, facing: 'right', priority: 100 }]
  };
  const restView = {
    phase: 'rest', mode: 'express', round: 2, hp: 20, credits: 6, open: true, places: 7,
    shop: [
      { id: 'mousse', name: '慕斯', tier: 1, role: 'front', factions: ['维多利亚'], power: 63, cost: 2, slot: 4, point: { x: 1523, y: 913 } },
      { id: 'click', name: '卡达', tier: 1, role: 'damage', factions: ['精准'], power: 62, cost: 2, slot: 2, point: { x: 1039, y: 913 } }
    ],
    confirmation: null, upgradeCost: 4, refreshCost: 1,
    upgradePoint: { x: 582, y: 913 }, refreshPoint: { x: 1805, y: 688 },
    toggleShopPoint: { x: 1766, y: 1005 }, canReady: true, readyPoint: { x: 1802, y: 172 }
  };
  const candidates = buildCandidates(restView, tracker, { calibration: cal, readyEarly: true });
  assert.ok(candidates.some(c => c.id === 'buy:4'));
  assert.ok(candidates.some(c => c.id === 'upgrade'));
  assert.ok(candidates.every(c => c.id !== 'ready'));

  let calls = 0;
  const usages = [];
  const advisor = createLlmAdvisor({
    gatewayUrl: 'http://mock.local/v1',
    model: 'DeepSeek-Flash',
    onUsage: (u, m) => usages.push({ u, m }),
    fetchImpl: async (url, init) => {
      calls++;
      const body = JSON.parse(init.body);
      if (body.response_format) return { ok: false, status: 400, text: async () => 'unsupported' };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'DeepSeek-Flash',
          usage: { prompt_tokens: 120, completion_tokens: 35 },
          choices: [{ message: { content: '{"actionId":"buy:2","plan":"精准远程补输出","reason":"前排已够补卡达"}' } }]
        })
      };
    }
  });
  const decision = await advisor.decide({ view: restView, tracker, candidates, remainingMs: 20_000 });
  assert.equal(calls, 2);
  assert.equal(decision?.actionId, 'buy:2');
  assert.equal(decision?.strategyPlan, '精准远程补输出');
  assert.equal(usages.length, 1);
  // 倒计时低于阈值时跳过模型，避免超时卡死
  assert.equal(await advisor.decide({ view: restView, tracker, candidates, remainingMs: 5000 }), null);

  // 幻觉动作 ID 被拒绝
  const badAdvisor = createLlmAdvisor({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '{"actionId":"click:999,999","plan":"乱点"}' } }] })
    })
  });
  assert.equal(await badAdvisor.decide({ view: restView, tracker, candidates, remainingMs: 20_000 }), null);
});

await check('本地实战记忆持久学习未知干员特质、记录复盘经验并生成蒸馏轨迹', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ark-mem-'));
  try {
    const memory = createGameMemoryStore({ file: path.join(tmpDir, 'game-memory.json') });
    const trajFile = path.join(tmpDir, 'trajectories.jsonl');
    const learned = memory.learnOperator(
      { id: 'op_new', name: '雪境新星', tier: 3, role: 'damage', factions: ['谢拉格'], unknown: true },
      { bought: true, detailText: '近卫 谢拉格 攻击使目标寒冷并提升自身攻速' }
    );
    assert.equal(learned.role, 'front');
    assert.equal(learned.unknown, false);
    assert.equal(memory.lookupOperator('雪境新星')?.factions.includes('谢拉格'), true);

    memory.recordMatch({
      mode: 'express',
      outcome: 'win',
      rounds: 9,
      hp: 18,
      trackerSnapshot: {
        owned: [{ id: 'op_new', name: '雪境新星', count: 2, factions: ['谢拉格'] }],
        factions: { 谢拉格: 3, 精准: 2 },
        totalUpgrades: 4
      },
      plan: '谢拉格3层+升本',
      lesson: '第2回合稳前排后连点升本，4回合凑齐3谢拉格稳过'
    });
    const ctxText = memory.promptContextFor([{ id: 'op_new', name: '雪境新星' }]);
    assert.match(ctxText, /雪境新星/);
    assert.match(ctxText, /谢拉格 1\/1胜/);
    assert.match(ctxText, /连点升本/);

    // 确认 reflectMatch 与轨迹落盘
    const tracker = createMatchTracker();
    const view = {
      phase: 'rest', mode: 'express', round: 2, hp: 20, credits: 6, open: true, places: 6,
      shop: [{ id: 'op_new2', name: '神秘干员', tier: 3, role: 'damage', factions: [], unknown: true, maybeItem: false, cost: 3, slot: 1, point: { x: 796, y: 913 } }],
      confirmation: null, upgradeCost: 1, refreshCost: 1,
      upgradePoint: { x: 582, y: 982 }, refreshPoint: { x: 1805, y: 688 },
      toggleShopPoint: { x: 1766, y: 1005 }, canReady: true, readyPoint: { x: 1802, y: 172 }
    };
    const candidates = buildCandidates(view, tracker, { memory, readyEarly: true });
    assert.ok(candidates.some(c => c.id === 'inspect:1'));
    const advisor = createLlmAdvisor({
      memory,
      trajectoryFile: trajFile,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"actionId":"inspect:1","plan":"先看新干员特质","reason":"未知3费干员先查详情","lesson":"优先升本开盟约"}' } }]
        })
      })
    });
    const decision = await advisor.decide({ view, tracker, candidates, remainingMs: 25_000 });
    assert.equal(decision?.actionId, 'inspect:1');
    assert.ok(fs.readFileSync(trajFile, 'utf8').includes('"actionId":"inspect:1"'));
    const lesson = await advisor.reflectMatch({ mode: 'express', outcome: 'win', rounds: 9, hp: 20, trackerSnapshot: { owned: [], factions: {}, totalUpgrades: 3 } });
    assert.equal(lesson, '优先升本开盟约');

    // PRTS Wiki 解析与自动学习（如摆渡人）
    const prtsSample = `{{CharinfoV2\n|干员名=摆渡人\n|特性=同时攻击阻挡的{{color|#00B0FF|所有敌人}}\n|稀有度=4\n|职业=近卫\n|分支=强攻手\n|所属国家=米诺斯\n|位置=近战位\n|标签=群攻 生存\n}}`;
    const parsedPrts = parsePrtsOperatorWikitext('摆渡人', prtsSample);
    assert.equal(parsedPrts?.role, 'front');
    assert.match(parsedPrts?.traitText, /强攻手.*同时攻击阻挡的所有敌人/);
    const mocked = await lookupPrtsOperator('摆渡人', {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ query: { pages: [{ revisions: [{ slots: { main: { content: prtsSample } } }] }] } })
      })
    });
    assert.equal(mocked?.name, '摆渡人');
    assert.equal(mocked?.role, 'front');
    assert.equal(await lookupPrtsOperator('不存在的装备卡', {
      fetchImpl: async () => ({ ok: true, json: async () => ({ query: { pages: [{ missing: true }] } }) })
    }), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('策略引擎兼顾三连、盟约、前排保护、升本与收起商店后拖拽部署', () => {
  const tracker = createMatchTracker();
  const mousse = { id: 'mousse', name: '慕斯', tier: 1, role: 'front', factions: ['维多利亚', '灵巧'], power: 63, cost: 2, slot: 1, point: { x: 796, y: 913 } };
  const click = { id: 'click', name: '卡达', tier: 1, role: 'damage', factions: ['奥术', '精准'], power: 62, cost: 2, slot: 2, point: { x: 1039, y: 913 } };
  tracker.recordBuy(mousse, 1);
  tracker.recordBuy(mousse, 1);
  assert.ok(scoreShopCard(mousse, { round: 2, places: 7, tracker }) > scoreShopCard(click, { round: 2, places: 7, tracker }) + 30);

  const calibration = {
    collapseShopBeforeDeploy: true,
    benchSlots: [{ slot: 1, x: 520, y: 960 }],
    boardTiles: [{ id: 'f1', lane: 'front', x: 880, y: 540, priority: 90 }]
  };
  const restOpen = {
    phase: 'rest', round: 2, credits: 10, open: true, places: 7,
    shop: [mousse, click], confirmation: null,
    upgradeCost: 4, refreshCost: 2,
    upgradePoint: { x: 520, y: 820 }, refreshPoint: { x: 1800, y: 680 },
    toggleShopPoint: { x: 1780, y: 990 }, canReady: true, readyPoint: { x: 1802, y: 172 }
  };
  const step1 = planRestAction(restOpen, tracker, { now: 1000, deadline: 40_000, calibration });
  assert.equal(step1.type, 'toggle-shop');
  assert.equal(step1.targetOpen, false);

  const step2 = planRestAction({ ...restOpen, open: false }, tracker, { now: 1200, deadline: 40_000, calibration });
  assert.equal(step2.type, 'deploy');
  assert.equal(step2.tile.id, 'f1');

  // 严格按实机核实的 benchUnits 匹配地面/高台，杜绝近战拖上高台或高台拖进地面
  const bothTilesCal = {
    collapseShopBeforeDeploy: true,
    benchSlots: [{ slot: 1, x: 1528, y: 885 }],
    boardTiles: [
      { id: 'g1', lane: 'front', x: 1330, y: 625, facing: 'right', priority: 100 },
      { id: 'h1', lane: 'back', x: 965, y: 765, facing: 'up', priority: 100 }
    ]
  };
  const benchUnits = new Map([[1, { id: 'indigo', name: '深靛', role: 'damage' }]]);
  const rangedCands = buildCandidates({ ...restOpen, open: false, occupiedBenchSlots: [1] }, tracker, {
    calibration: bothTilesCal, benchUnits
  });
  assert.equal(rangedCands.filter(c => c.id.startsWith('deploy:')).every(c => c.plan.tile.lane === 'back'), true);
  const expressCands = buildCandidates({ ...restOpen, open: false, mode: 'express', occupiedBenchSlots: [1] }, tracker, {
    calibration: bothTilesCal, benchUnits
  });
  const expressLanes = expressCands.filter(c => c.id.startsWith('deploy:')).map(c => c.plan.tile.lane);
  assert.deepEqual(new Set(expressLanes), new Set(['front', 'back']));
  const meleeBench = new Map([[1, { id: 'op_ferry', name: '摆渡人', role: 'front' }]]);
  const meleeCands = buildCandidates({ ...restOpen, open: false, occupiedBenchSlots: [1] }, tracker, {
    calibration: bothTilesCal, benchUnits: meleeBench
  });
  assert.equal(meleeCands.filter(c => c.id.startsWith('deploy:')).every(c => c.plan.tile.lane === 'front'), true);

  tracker.recordDeploy({ operator: mousse, tileId: 'f1', benchSlot: 1, round: 2 });
  const step3 = planRestAction({ ...restOpen, places: 0 }, tracker, { now: 1500, deadline: 40_000, calibration: null });
  assert.equal(step3.type, 'upgrade');

  assert.notEqual(planRestAction(restOpen, tracker, { now: 38_000, deadline: 40_000 })?.type, 'ready');
  const deadlineReady = planRestAction({ ...restOpen, credits: 0 }, tracker, { now: 38_000, deadline: 40_000 });
  assert.equal(deadlineReady.type, 'ready');
});

await check('标定存储持久化并拒绝重复槽位/越界坐标，帧诊断输出关键按钮', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ark-cal-'));
  try {
    const store = createCalibrationStore({ file: path.join(tmpDir, 'calibration.json') });
    assert.ok(store.getProfile('express-default'));
    const saved = store.saveProfile('map-1', {
      mode: 'express',
      benchSlots: [{ slot: 1, x: 500, y: 950 }],
      boardTiles: [{ id: 'm1', lane: 'front', x: 960, y: 540, priority: 80 }]
    }, { activate: true });
    assert.equal(saved.benchSlots.length, 1);
    assert.equal(store.getProfile().boardTiles[0].id, 'm1');
    assert.throws(() => store.saveProfile('bad', {
      benchSlots: [{ slot: 1, x: 500, y: 950 }, { slot: 1, x: 600, y: 950 }]
    }), /不唯一/);
    assert.throws(() => store.saveProfile('bad/name', {}), /校准配置名/);
    const report = inspectFrame(
      { capturedAt: 123, width: 1920, height: 1080 },
      { angle: 0, crops: { round: '1' }, lines: [line('准备就绪', 1740, 160)] },
      { phase: 'rest', round: 1 }
    );
    assert.equal(report.keywords.length, 1);
    assert.equal(report.keywords[0].text, '准备就绪');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('已标定的极速地图前三回合让摆渡人先接敌、角峰留在蓝门附近', () => {
  const tracker = createMatchTracker();
  const profile = {
    benchSlots: [{ slot: 1, x: 1528, y: 885 }],
    boardTiles: [
      { id: 'g_top_1', x: 840, y: 325, lane: 'front', priority: 100 },
      { id: 'g_choke_1', x: 810, y: 625, lane: 'front', priority: 96 },
      { id: 'g_choke_2', x: 705, y: 650, lane: 'front', priority: 98 }
    ]
  };
  const ferry = matchOperatorName('跹摆渡人');
  const estone = matchOperatorName('角峰');
  assert.equal(ferry.name, '摆渡人');
  assert.equal(pickDeployTarget(ferry, profile, tracker, 1, null, 3).tile.id, 'g_choke_1');
  assert.equal(pickDeployTarget(estone, profile, tracker, 1, null, 1).tile.id, 'g_choke_2');
  assert.equal(pickDeployTarget(ferry, profile, tracker, 1, null, 4).tile.id, 'g_top_1');
  assert.equal(pickDeployTarget(ferry, { ...profile, boardTiles: profile.boardTiles.slice(0, 2) }, tracker, 1, null, 3).tile.id, 'g_top_1');
});

await check('多回合 play-express 闭环完成选策略、购牌、部署、升本、刷新、准备与胜利结算', async () => {
  let clock = 1_000_000;
  let frameId = 0;
  const calibration = {
    collapseShopBeforeDeploy: true,
    benchSlots: [{ slot: 1, x: 500, y: 950 }],
    boardTiles: [{ id: 'f1', lane: 'front', x: 920, y: 520, priority: 90 }]
  };
  const states = [
    // 0: strategy (needs 2 identical opening frames)
    {
      lines: [line('极速模拟', 220, 42), line('选择策略', 900, 120), line('稳健防线', 420, 480), line('确认选择', 920, 860)],
      crops: { round: '1' }
    },
    // 1: round 1 rest open, 慕斯 cost 2, credits 2, places 8
    {
      lines: [
        line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：8', 1680, 575), line('刷新', 1780, 676), line('收起', 1740, 989),
        line('慕斯', 1440, 995)
      ],
      crops: { round: '1', money: '2', cost4: '2', refresh: '2' }
    },
    // 2: round 1 confirm modal for 慕斯
    {
      lines: [
        line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：8', 1680, 575), line('刷新', 1780, 676), line('慕斯', 40, 280),
        line('确认购买', 1440, 995)
      ],
      crops: { round: '1', money: '2', cost4: '2', refresh: '2' }
    },
    // 3: round 1 after buy (credits 0, shop empty, open) -> will close shop to deploy
    {
      lines: [
        line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：8', 1680, 575), line('刷新', 1780, 676), line('收起', 1740, 989)
      ],
      crops: { round: '1', money: '0', refresh: '2' }
    },
    // 4: round 1 shop closed -> will drag deploy bench -> f1
    {
      lines: [
        line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：8', 1680, 575), line('展开', 1740, 989)
      ],
      crops: { round: '1', money: '0' }
    },
    // 5: round 1 deployed (places 7, credits 0 -> readyEarly triggers ready)
    {
      lines: [
        line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 575), line('展开', 1740, 989)
      ],
      crops: { round: '1', money: '0' }
    },
    // 6: round 2 rest open (upgrade cost 4, credits 6 -> upgrade!)
    {
      lines: [
        line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 575), line('刷新', 1780, 676), line('升级', 500, 810),
        line('收起', 1740, 989)
      ],
      crops: { round: '2', money: '6', upgrade: '4', refresh: '2' }
    },
    // 7: round 2 after upgrade, spend the remaining 2 credits on a refresh
    {
      lines: [
        line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 575), line('刷新', 1780, 676), line('升级', 500, 810),
        line('收起', 1740, 989)
      ],
      crops: { round: '2', money: '2', upgrade: '6', refresh: '2' }
    },
    // 8: round 2 after refresh, ready at zero
    {
      lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 575), line('收起', 1740, 989)],
      crops: { round: '2', money: '0', refresh: '2' }
    },
    // 9: confirm-ready dialog after clicking ready
    {
      lines: [
        line('确认准备吗？', 880, 410),
        line('当前尚有未使用的指令，确认不使用指令进入战斗吗？', 620, 465),
        line('取消', 460, 675), line('确认', 1420, 675)
      ],
      crops: {}
    },
    // 10: victory result screen
    {
      lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320), line('确认', 920, 880)],
      crops: {}
    }
  ];
  let idx = 0;
  let strategyClicks = 0;
  let transitionCaptureFailed = false;
  const gestures = [];
  const control = {
    async capture() {
      clock += 60;
      if (idx === 6 && !transitionCaptureFailed) {
        transitionCaptureFailed = true;
        throw Object.assign(new Error('暂时无法读取转场画面'), { code: 'capture-temporary' });
      }
      return { frameId: ++frameId, capturedAt: clock, width: 1920, height: 1080, jpeg: String(idx) };
    },
    async apply(fr, req) {
      gestures.push(req.face ? 'deploy-face' : (req.to ? 'drag' : 'click'));
      if (idx === 0) {
        strategyClicks++;
        if (strategyClicks >= 2) idx = 1;
      } else if (idx < states.length - 1) {
        idx++;
      }
    }
  };
  const reader = {
    async read(jpeg) {
      return states[Number(jpeg)];
    }
  };
  const result = await runExpressPractice({
    control,
    reader,
    mode: 'play-express',
    restSeconds: 70,
    calibration,
    readyEarly: true,
    now: () => clock,
    pause: ms => { clock += ms; return Promise.resolve(); }
  });
  assert.equal(result.result, 'match-completed');
  assert.equal(result.status, 'win');
  assert.equal(transitionCaptureFailed, true);
  assert.ok(gestures.includes('deploy-face'));
  assert.equal(result.tracker.deployedTiles[0], 'f1');
  assert.equal(result.tracker.owned[0].id, 'mousse');
});

await check('play-express 连续未确认操作后自动停手', async () => {
  let clock = 2_000_000;
  let frameId = 0;
  const stuck = {
    lines: [
      line('极速模拟', 220, 42), line('休息一下', 920, 42), line('准备就绪', 1740, 160),
      line('剩余可放置角色：8', 1680, 575), line('刷新', 1780, 676), line('收起', 1740, 989),
      line('慕斯', 1440, 995)
    ],
    crops: { round: '1', money: '6', cost4: '2', refresh: '2' }
  };
  const control = {
    async capture() {
      clock += 200;
      return { frameId: ++frameId, capturedAt: clock, width: 1920, height: 1080, jpeg: 'stuck' };
    },
    async apply() {}
  };
  const reader = { async read() { return stuck; } };
  const result = await runExpressPractice({
    control,
    reader,
    mode: 'play-express',
    restSeconds: 70,
    now: () => clock,
    pause: ms => { clock += ms; return Promise.resolve(); }
  });
  assert.equal(result.result, 'stopped');
  assert.match(result.reason, /连续 2 次操作未确认/);
});

await check('模型超时回退本地规则前必须重采新鲜画面，避免旧帧过期', async () => {
  let clock = 4_000_000;
  let frameId = 0;
  let appliedFrameAge = -1;
  const frames = [
    {
      lines: [
        line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 575), line('冻结', 1580, 675), line('刷新', 1798, 676),
        line('升级', 520, 980), line('慕斯', 1440, 1005)
      ],
      crops: { round: '2', money: '6', cost4: '2', upgrade: '2', refresh: '1' }
    },
    { lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} }
  ];
  let idx = 0;
  const slowNullAdvisor = {
    async decide() {
      clock += 6000; // 模拟模型思考 6 秒后超时返回 null
      return null;
    },
    getLastPlan: () => ''
  };
  const control = {
    async capture() {
      clock += 80;
      return { frameId: ++frameId, capturedAt: clock, width: 1920, height: 1080, jpeg: String(idx) };
    },
    async apply(fr) {
      appliedFrameAge = clock - fr.capturedAt;
      idx = 1;
    }
  };
  const reader = { async read(jpeg) { return frames[Number(jpeg)]; } };
  const result = await runExpressPractice({
    control,
    reader,
    advisor: slowNullAdvisor,
    mode: 'play-express',
    restSeconds: 70,
    readyEarly: true,
    now: () => clock,
    pause: ms => { clock += ms; return Promise.resolve(); }
  });
  assert.ok(appliedFrameAge >= 0 && appliedFrameAge < 500, `回退动作帧龄应 <500ms，实际 ${appliedFrameAge}`);
  assert.ok(['match-completed', 'stopped'].includes(result.result));
});

await check('自主视觉 Agent 可自由调用 buy/upgrade/deploy/save_memory/ready 等原子操作并过弹窗结算', async () => {
  assert.equal(parseAgentCommand('```json\n{"tool":"deploy","args":{"benchSlot":1,"toX":1330,"toY":625,"facing":"right"}}\n```')?.tool, 'deploy');
  assert.equal(parseAgentCommand('invalid'), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ark-agent-'));
  try {
    const memory = createGameMemoryStore({ file: path.join(tmpDir, 'game-memory.json') });
    let frameId = 0;
    const actionsLog = [];
    let phaseStep = 0;
    const screens = [
      // 0: rest open, 1 credit left, upgrade 1
      {
        lines: [
          line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
          line('剩余可放置角色：8', 1680, 575), line('冻结', 1580, 675), line('刷新', 1798, 676),
          line('升级', 520, 980), line('慕斯', 1440, 1005)
        ],
        crops: { round: '2', money: '1', cost4: '2', upgrade: '1', refresh: '1' }
      },
      // 1: rest open after upgrade, credits 0
      {
        lines: [
          line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
          line('剩余可放置角色：8', 1680, 575), line('冻结', 1580, 675), line('刷新', 1798, 676),
          line('升级', 520, 980)
        ],
        crops: { round: '2', money: '0', upgrade: '1', refresh: '1' }
      },
      // 2: shop remains open after deploying a visible reserve operator
      {
        lines: [
          line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
          line('剩余可放置角色：7', 1680, 575), line('收起', 1740, 995)
        ],
        crops: { round: '2', money: '0' }
      },
      // 3: confirm-ready dialog
      {
        lines: [line('确认准备吗？', 880, 410), line('确认', 1420, 675)],
        crops: {}
      },
      // 4: result win
      {
        lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320)],
        crops: {}
      }
    ];
    const llmReplies = [
      '{"tool":"upgrade","args":{"times":1},"plan":"先升本再布阵","thought":"2回合先买经验升本"}',
      '{"tool":"deploy","args":{"fromX":1388,"fromY":684,"toX":1225,"toY":511,"facing":"right"},"plan":"卡右路","thought":"从可见整备位直接部署"}',
      '{"tool":"save_memory","args":{"kind":"map","name":"沙漠图","text":"右路1330,625为强力卡口"},"plan":"记图","thought":"保存地图观察"}',
      '{"tool":"ready","args":{},"plan":"开战","thought":"准备进入战斗"}'
    ];
    let replyIdx = 0;
    const control = {
      async capture() {
        return { frameId: ++frameId, capturedAt: Date.now(), width: 1920, height: 1080, jpeg: String(phaseStep) };
      },
      async apply(fr, req) {
        actionsLog.push(req);
        if (phaseStep === 0 && req.from.x === 582) phaseStep = 1;
        else if (phaseStep === 1 && req.face) phaseStep = 2;
        else if (phaseStep === 2 && req.from.x === 1802) phaseStep = 3;
        else if (phaseStep === 3 && req.from.x >= 1400) phaseStep = 4;
      }
    };
    const reader = {
      async read(jpeg) { return { ...screens[Number(jpeg)], gridJpeg: 'stubgrid' }; }
    };
    const res = await runAgentMatch({
      control,
      reader,
      memory,
      useVision: true,
      pause: async () => {},
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: llmReplies[replyIdx++] } }] })
      })
    });
    assert.equal(res.result, 'match-completed');
    assert.equal(res.status, 'win');
    assert.ok(actionsLog.some(a => a.face && a.from.x === 1388 && a.to.x === 1225 && a.to.y === 511));
    assert.ok(memory.summary().recentLessons.some(l => l.includes('沙漠图')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('PRTS 盟约解析与缓存、左侧盟约激活/未激活色彩判别、禁用盟约查询与空视图安全保护', async () => {
  const sampleWiki = [
    '{{卫戍协议/盟约|盟约=坚守|人数=2|效果=我方{{color|#0098DC|坚守}}干员防御力提升|干员={{干员头像|摆渡人}}{{干员头像|米格鲁}}}}',
    '{{卫戍协议/盟约|盟约=维多利亚|人数=3|效果=每携带一件装备攻击力提升|干员={{干员头像|慕斯}}{{干员头像|风笛}}}}'
  ].join('\n');
  const parsed = parsePrtsCovenantWikitext(sampleWiki);
  assert.equal(parsed.covenants['坚守']?.required, 2);
  assert.match(parsed.covenants['坚守']?.effect ?? '', /防御力提升/);
  assert.deepEqual(parsed.operatorCovenants['摆渡人'], ['坚守']);
  assert.deepEqual(parsed.operatorCovenants['慕斯'], ['维多利亚']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ark-cov-'));
  try {
    const cache = createPrtsCovenantCache({ file: path.join(tmpDir, 'prts-covenants.json') });
    await cache.sync({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          query: { pages: [{ revisions: [{ slots: { main: { content: sampleWiki } } }] }] }
        })
      })
    });
    assert.equal(cache.lookupCovenant('维多利亚')?.required, 3);
    assert.deepEqual(cache.lookupOperatorCovenants('摆渡人'), ['坚守']);

    // 左侧盟约色彩活跃度：colorPct >= 14 判为已激活，< 14 判为未激活
    const viewWithBadges = readExpressPage(
      { width: 1920, height: 1080 },
      {
        lines: [
          line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
          line('剩余可放置角色：7', 1680, 575), line('冻结', 1580, 675), line('刷新', 1798, 676),
          { ...line('坚守', 70, 260), colorPct: 32 },
          { ...line('不屈', 70, 320), colorPct: 2 },
          { ...line('维多利亚', 70, 380), colorPct: 0 }
        ],
        crops: { round: '2', money: '6', refresh: '1' }
      }
    );
    assert.equal(viewWithBadges.covenants.length, 3);
    assert.equal(viewWithBadges.covenants.find(c => c.name === '坚守')?.active, true);
    assert.equal(viewWithBadges.covenants.find(c => c.name === '不屈')?.active, false);
    assert.equal(viewWithBadges.covenants.find(c => c.name === '维多利亚')?.active, false);

    // 详情面板打开时不误报左侧盟约徽章
    const viewDetail = readExpressPage(
      { width: 1920, height: 1080 },
      {
        lines: [
          line('极速', 220, 42), line('摆渡人', 120, 120),
          line('攻击 544', 100, 220), line('防御 258', 100, 260),
          { ...line('坚守', 70, 320), colorPct: 40 }
        ],
        crops: { round: '2', money: '6', mode: '极速' }
      }
    );
    assert.equal(viewDetail.detailOpen, true);
    assert.equal(viewDetail.covenants.length, 0);

    // primitives: buy 在 mid.view === null 时不能抛错；inspect_covenant 秒查 PRTS；check_banned_covenants 点击 (500,45) 提取禁选盟约
    const clicks = [];
    let obsIdx = 0;
    const obsQueue = [
      { view: { phase: 'rest', round: 2, open: true, credits: 6, shop: [{ id: 'ferry', slot: 1, name: '摆渡人', cost: 2, role: 'front', factions: ['坚守'], point: { x: 796, y: 913 } }] }, debugLines: [] },
      { view: null, debugLines: [] },
      { view: { phase: 'rest', round: 2, open: true, credits: 4, shop: [] }, debugLines: [] },
      { view: null, debugLines: ['本局已禁用盟约', '维多利亚', '伊比利亚'] }
    ];
    const primitives = createPrimitives({
      control: {
        async capture() { return { frameId: 1, capturedAt: Date.now(), width: 1920, height: 1080, jpeg: 'x' }; },
        async apply(_fr, req) { clicks.push(req.from); }
      },
      observe: async () => obsQueue[obsIdx++] ?? { view: null, debugLines: [] },
      covenantCache: cache,
      pause: async () => {}
    });
    const buyRes = await primitives.execute('buy', { slot: 1 });
    assert.equal(buyRes.ok, true);
    assert.equal(buyRes.creditsAfter, 4);

    const covRes = await primitives.execute('inspect_covenant', { name: '坚守' });
    assert.equal(covRes.ok, true);
    assert.equal(covRes.source, 'prts');
    assert.equal(covRes.required, 2);

    const banRes = await primitives.execute('check_banned_covenants', {});
    assert.equal(banRes.ok, true);
    assert.deepEqual(banRes.banned, ['维多利亚', '伊比利亚']);
    assert.ok(clicks.some(p => p.x === 500 && p.y === 45));
    // 关闭弹窗必须点击右上安全空白 (1580, 140)，绝不能再点击屏幕中央 (960, 460) 防误卖
    assert.ok(clicks.some(p => p.x === 1580 && p.y === 140));
    assert.ok(!clicks.some(p => p.x === 960 && p.y === 460));

    // 摆渡人尾部 OCR 噪声与坚守/不屈前排定位识别；同槽购买确认兼容星级/图标 OCR 前后缀（如「四风丸」vs「风丸」）
    const ferryman = fallbackOperator('摆渡人丷“', 2, '攻击544防御258费用20', ['坚守', '不屈']);
    assert.equal(ferryman?.name, '摆渡人');
    assert.equal(ferryman?.role, 'front');
    assert.equal(matchOperatorName('四风丸')?.name, '风丸');
    assert.equal(matchOperatorName('奥斯塔回》v')?.name, '奥斯塔');
    assert.equal(sameCard({ slot: 4, id: 'op_a', name: '四风丸', cost: 2 }, { slot: 4, id: 'op_b', name: '风丸', cost: 2 }), true);
    assert.equal(sameCard({ slot: 4, id: 'mousse', name: '慕斯', cost: 2 }, { slot: 4, id: 'click', name: '卡达', cost: 2 }), false);

    // 多盟约干员禁选规则：当且仅当全部所属盟约都被 ban 才算被 ban
    assert.equal(isOperatorBannedByCovenants(['维多利亚', '灵巧'], ['维多利亚']), false);
    assert.equal(isOperatorBannedByCovenants(['维多利亚', '灵巧'], ['维多利亚', '灵巧']), true);
    assert.equal(isOperatorBannedByCovenants(['坚守'], ['坚守']), true);
    assert.equal(isOperatorBannedByCovenants([], ['坚守']), false);
    // sampleWiki 中 慕斯/风笛 仅有 维多利亚，禁 维多利亚 会被移出；若额外有 灵巧 则不会被移出
    const bannedOpsOnlyVic = listBannedOperatorsFromCache(cache, ['维多利亚']);
    assert.ok(bannedOpsOnlyVic.includes('慕斯') && !bannedOpsOnlyVic.includes('摆渡人'));
    const multiCache = { read: () => ({ operatorCovenants: { 慕斯: ['维多利亚', '灵巧'], 摆渡人: ['坚守'] } }) };
    assert.deepEqual(listBannedOperatorsFromCache(multiCache, ['维多利亚']), []);
    assert.deepEqual(listBannedOperatorsFromCache(multiCache, ['维多利亚', '灵巧']), ['慕斯']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('自主 Agent 批量动作执行、遇刷新/失败提前截断与智能视觉门控（开商店纯文本加速、关商店自动看图）', async () => {
  const batchCmd = parseAgentCommand('{"actions":[{"tool":"upgrade","args":{"times":1}},{"tool":"buy","args":{"slot":4}},{"tool":"toggle_shop","args":{}},{"tool":"ready","args":{}}],"plan":"批量运营","thought":"3步上限"}');
  assert.equal(batchCmd.actions.length, 3);
  assert.equal(batchCmd.tool, 'upgrade');

  assert.equal(shouldUseVisionForTurn({
    visionMode: 'smart',
    view: { phase: 'rest', open: true, detailOpen: false, shop: [{ slot: 1 }] },
    lastStepOk: true
  }), false);
  assert.equal(shouldUseVisionForTurn({
    visionMode: 'smart',
    view: { phase: 'rest', open: false, detailOpen: false, shop: [] },
    lastStepOk: true
  }), true);
  assert.equal(shouldUseVisionForTurn({
    visionMode: 'smart',
    view: { phase: 'rest', open: true, detailOpen: false, shop: [{ slot: 1 }] },
    lastStepOk: false
  }), true);

  let phaseStep = 0;
  const screens = [
    // 0: 商店展开，最后 1 金用于升本 -> 纯文本批量 [upgrade, toggle_shop]
    {
      lines: [
        line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 575), line('冻结', 1580, 675), line('刷新', 1798, 676),
        line('升级', 520, 980), line('慕斯', 1440, 1005),
        { ...line('坚守', 70, 260), colorPct: 28 }, { ...line('维多利亚', 70, 320), colorPct: 3 }
      ],
      crops: { round: '1', money: '1', cost4: '2', upgrade: '1', refresh: '1' }
    },
    // 1: 升本后资金归零，商店仍开
    {
      lines: [
        line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 575), line('冻结', 1580, 675), line('刷新', 1798, 676),
        line('升级', 520, 980), line('慕斯', 1440, 1005)
      ],
      crops: { round: '1', money: '0', cost4: '2', upgrade: '1', refresh: '1' }
    },
    // 2: 商店已收起 -> 必须自动开启视觉附带 image_url
    {
      lines: [
        line('极速模拟', 220, 42), line('准备就绪', 1740, 160),
        line('剩余可放置角色：7', 1680, 688), line('展开', 1740, 995)
      ],
      crops: { round: '1', money: '0' }
    },
    // 3: 胜利结算
    { lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} }
  ];
  const capturedPayloads = [];
  const replies = [
    '{"actions":[{"tool":"upgrade","args":{"times":1}},{"tool":"toggle_shop","args":{}}],"plan":"批升本收商店","thought":"纯文本批量执行"}',
    '{"actions":[{"tool":"ready","args":{}}],"plan":"开战","thought":"看图确认完毕"}'
  ];
  let replyIdx = 0;
  const res = await runAgentMatch({
    control: {
      async capture() { return { frameId: 1, capturedAt: Date.now(), width: 1920, height: 1080, jpeg: String(phaseStep) }; },
      async apply(_fr, req) {
        if (phaseStep === 0 && req.from.x === 582) phaseStep = 1;
        else if (phaseStep === 1 && req.from.x >= 1700 && req.from.y >= 900) phaseStep = 2;
        else if (phaseStep === 2 && req.from.x === 1802) phaseStep = 3;
      }
    },
    reader: {
      async read(jpeg, _sig, _crops, _probes, opts) {
        return { ...screens[Number(jpeg)], gridJpeg: opts?.grid ? 'grid-960x540' : undefined };
      }
    },
    covenantCache: {
      lookupOperatorTrait: name => name === '慕斯' ? {
        type: '持续叠加', base: '【休整期结束时】维多利亚层数+1',
        elite: '【休整期结束时】维多利亚层数+2'
      } : null
    },
    visionMode: 'smart',
    pause: async () => {},
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      capturedPayloads.push(body.messages[0].content);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: replies[replyIdx++] } }] })
      };
    }
  });
  assert.equal(res.result, 'match-completed');
  assert.equal(capturedPayloads.length, 2);
  // 第1轮商店展开：纯文本字符串，且包含 坚守(已激活) 与 维多利亚(未激活)
  assert.equal(typeof capturedPayloads[0], 'string');
  assert.match(capturedPayloads[0], /坚守\(已激活/);
  assert.match(capturedPayloads[0], /维多利亚\(未激活/);
  assert.match(capturedPayloads[0], /槽4:慕斯.*初始.*层数\+1.*精锐.*层数\+2/);
  // 第2轮商店收起：自动切换为多模态数组并附带网格图
  assert.ok(Array.isArray(capturedPayloads[1]));
  assert.equal(capturedPayloads[1][1].type, 'image_url');
});

const root = fileURLToPath(new URL('../', import.meta.url));
const notices = [];
let failNotice = false;
const config = { arknightsCoop: { enabled: true, groupId: '123456' }, plugins: { disabled: [] } };
const host = createPluginHost({
  root,
  dirs: [path.join(root, 'plugins')],
  getConfig: () => config,
  setConfig(keyPath, val) {
    const [ns, field] = String(keyPath).split('.');
    if (ns && field) {
      if (!config[ns]) config[ns] = {};
      config[ns][field] = val;
    }
  },
  services: {
    send: {
      groupNotice(...args) {
        if (failNotice) throw new Error('测试通知失败');
        notices.push(args);
      }
    }
  }
});
try {
  await host.load({ only: ['arknights-coop', 'media-tools'] });
  await host.start();
  await check('只给绑定的群发布战况，控制台回放不发群', async () => {
    const plugin = host.get('arknights-coop');
    const route = host.getContext('arknights-coop').console.routes.find(item => item.path.endsWith('/replay'));
    const response = await new Promise(resolve => route.handler({}, {}, {}, { sendJson: resolve }));
    assert.equal(response.status, 'win');
    assert.equal(notices.length, 0);
    const client = {
      observe: () => ({ ...frame, phase: 'result', result: 'loss', capturedAt: Date.now() })
    };
    assert.equal((await plugin.startMatch(client)).status, 'loss');
    assert.equal(notices.length, 1);
    assert.equal(notices[0][0], 'group:123456');
    assert.match(plugin.promptFor('group:123456'), /本局失败/);
    assert.equal(plugin.promptFor('group:654321'), '');
    assert.equal(notices[0][2].isCurrent(), true);
    config.arknightsCoop.enabled = false;
    assert.equal(notices[0][2].isCurrent(), false);
    await assert.rejects(() => plugin.startMatch(client), /未启用/);
  });
  await check('群通知失败时仍保留实机结算', async () => {
    config.arknightsCoop.enabled = true;
    failNotice = true;
    const client = { observe: () => ({ ...frame, phase: 'result', result: 'win', capturedAt: Date.now() }) };
    const plugin = host.get('arknights-coop');
    assert.equal((await plugin.startMatch(client)).status, 'win');
    assert.match(plugin.promptFor('group:123456'), /本局胜利/);
  });
  await check('极速自动对局接入插件战况回报，非本机请求被标定和启动路由拒绝', async () => {
    failNotice = false;
    notices.length = 0;
    const plugin = host.get('arknights-coop');
    const routes = host.getContext('arknights-coop').console.routes;
    const calRoute = routes.find(item => item.path.endsWith('/calibration') && item.method === 'GET');
    const startRoute = routes.find(item => item.path.endsWith('/start-express'));
    const remoteRes = await new Promise(resolve => calRoute.handler({ socket: { remoteAddress: '192.168.1.9' } }, {}, {}, { sendJson: (body, code) => resolve({ body, code }) }));
    assert.equal(remoteRes.code, 403);
    const remoteStart = await new Promise(resolve => startRoute.handler({ socket: { remoteAddress: '10.0.0.2' } }, {}, {}, { sendJson: (body, code) => resolve({ body, code }) }));
    assert.equal(remoteStart.code, 403);
    const simRoute = routes.find(item => item.path.endsWith('/simulate'));
    const remoteSim = await new Promise(resolve => simRoute.handler({ socket: { remoteAddress: '10.0.0.2' } }, {}, {}, { sendJson: (body, code) => resolve({ body, code }) }));
    assert.equal(remoteSim.code, 403);
    const panelRoute = routes.find(item => item.path.endsWith('/panel'));
    const liveSimRoute = routes.find(item => item.path.endsWith('/live-sim'));
    assert.ok(panelRoute && liveSimRoute);
    const remotePanel = await new Promise(resolve => panelRoute.handler({ socket: { remoteAddress: '10.0.0.2' } }, {}, {}, { sendJson: (body, code) => resolve({ body, code }) }));
    assert.equal(remotePanel.code, 403);
    const remoteLive = await new Promise(resolve => liveSimRoute.handler({ socket: { remoteAddress: '10.0.0.2' } }, {}, {}, { sendJson: (body, code) => resolve({ body, code }) }));
    assert.equal(remoteLive.code, 403);
    // 本机访问 /panel 返回带 CSP 的极简前端看板 HTML，/live-sim 返回只读快照与 CORS 头
    let panelStatus = 0; let panelHeaders = {}; let panelBody = '';
    panelRoute.handler(
      { socket: { remoteAddress: '127.0.0.1' } },
      { writeHead(code, headers) { panelStatus = code; panelHeaders = headers; }, end(text) { panelBody = text; } },
      {},
      { sendJson() {} }
    );
    assert.equal(panelStatus, 200);
    assert.match(panelHeaders['Content-Security-Policy'] || '', /frame-ancestors 'self'/);
    assert.match(panelBody, /极简棋盘与人物站位/);
    assert.match(panelBody, /盟约激活与预计叠层/);

    let liveStatus = 0; let liveHeaders = {}; let liveBody = '';
    liveSimRoute.handler(
      { socket: { remoteAddress: '127.0.0.1' } },
      { writeHead(code, headers) { liveStatus = code; liveHeaders = headers; }, end(text) { liveBody = text; } },
      {},
      { sendJson() {} }
    );
    assert.equal(liveStatus, 200);
    assert.equal(liveHeaders['Access-Control-Allow-Origin'], '*');
    assert.equal(JSON.parse(liveBody).ok, true);
    // console.card.json 已声明 panel 且通过插件宿主声明式卡片校验
    const meta = host.list().find(p => p.id === 'arknights-coop');
    assert.equal(meta?.consoleCard?.panel, '/api/plugins/arknights-coop/panel');
    assert.equal(meta?.consoleCardError, '');
    // 控制台通用配置卡提交 switch 时会传字符串 "true"/"false"，插件 set 必须兼容并拒绝非法值
    const enabledItem = host.getContext('arknights-coop').console.configItems.find(x => x.key === 'enabled');
    assert.ok(enabledItem);
    enabledItem.set('false');
    assert.equal(enabledItem.get(), false);
    enabledItem.set('true');
    assert.equal(enabledItem.get(), true);
    assert.throws(() => enabledItem.set('maybe'), /开或关/);

    let clock = 3_000_000;
    let fid = 0;
    const winResult = await plugin.startExpressMatch({
      advisor: null,
      control: {
        async capture() { clock += 50; return { frameId: ++fid, capturedAt: clock, width: 1920, height: 1080, jpeg: 'win' }; },
        async apply() {}
      },
      reader: {
        async read() { return { lines: [line('卫戍协议 极速模拟', 220, 42), line('行动成功', 880, 320)], crops: {} }; }
      },
      now: () => clock,
      pause: ms => { clock += ms; return Promise.resolve(); }
    });
    assert.equal(winResult.result, 'match-completed');
    assert.equal(winResult.status, 'win');
    assert.equal(notices.length, 1);
    assert.match(plugin.promptFor('group:123456'), /本局胜利/);
  });
  await check('本地轻量计算器精确判别盟约激活/未激活、计算预计叠层、三连精锐化与摆阵收益，且 PRTS 公式可叠加', async () => {
    const formula = extractBondFormula('【炎】干员攻击力+(23+0.9×层数)%');
    assert.deepEqual(formula, { sign: '+', base: 23, perStack: 0.9, unit: '%', raw: '+(23+0.9×层数)%' });

    const mockCatalog = mergePrtsIntoCatalog({
      version: 'test-act3',
      bonds: {
        奥术: { id: 'arcaneShip', name: '奥术', isCore: false, activeCount: 2, thresholds: [2, 3], countsHand: false, noStack: false, layerMilestones: [], desc: '法术追伤' },
        坚守: { id: 'steadShip', name: '坚守', isCore: false, activeCount: 2, thresholds: [2, 3], countsHand: false, noStack: false, layerMilestones: [], desc: '生命提升' },
        不屈: { id: 'indomShip', name: '不屈', isCore: false, activeCount: 2, thresholds: [2, 3], countsHand: false, noStack: false, layerMilestones: [], desc: '保命反打' },
        远见: { id: 'visiShip', name: '远见', isCore: false, activeCount: 2, thresholds: [2], countsHand: true, noStack: false, layerMilestones: [], desc: '手牌也计入' }
      },
      operators: {
        卡达: {
          name: '卡达', tier: 1, price: 2, sellPrice: 1, position: 'RANGED', role: 'damage', bonds: ['奥术'],
          garrisonsNormal: [{ id: 'g1', eventType: 'SERVER_PREP_FIN', effectType: 'SERVER_ADD_BOND', conditionKey: 'character_target_inboard', targetBonds: ['奥术'], bb: { count: 1 }, desc: '<休整期结束时>使已激活的【奥术】层数+1' }],
          garrisonsGolden: [{ id: 'g1b', eventType: 'SERVER_PREP_FIN', effectType: 'SERVER_ADD_BOND', conditionKey: 'character_target_inboard', targetBonds: ['奥术'], bb: { count: 2 }, desc: '<休整期结束时>使已激活的【奥术】层数+2' }]
        },
        星源: {
          name: '星源', tier: 2, price: 3, sellPrice: 2, position: 'RANGED', role: 'damage', bonds: ['奥术'],
          garrisonsNormal: [{ id: 'g2', eventType: 'SERVER_PREP_FIN', effectType: 'SERVER_ADD_BOND', conditionKey: 'character_target_inboard', targetBonds: ['奥术'], bb: { count: 2 }, desc: '<休整期结束时>使已激活的【奥术】层数+2' }],
          garrisonsGolden: []
        },
        摆渡人: {
          name: '摆渡人', tier: 1, price: 2, sellPrice: 1, position: 'MELEE', role: 'front', bonds: ['坚守', '不屈'],
          garrisonsNormal: [{ id: 'g3', eventType: 'SERVER_GAIN', effectType: 'SERVER_ADD_BOND', conditionKey: '', targetBonds: ['坚守', '不屈'], bb: { count: 1 }, desc: '<获得时>【坚守】【不屈】层数+1' }],
          garrisonsGolden: [{ id: 'g3b', eventType: 'SERVER_GAIN', effectType: 'SERVER_ADD_BOND', conditionKey: '', targetBonds: ['坚守', '不屈'], bb: { count: 2 }, desc: '<获得时>【坚守】【不屈】层数+2' }]
        },
        远见甲: { name: '远见甲', tier: 1, price: 2, sellPrice: 1, position: 'RANGED', role: 'support', bonds: ['远见'], garrisonsNormal: [], garrisonsGolden: [] },
        远见乙: { name: '远见乙', tier: 1, price: 2, sellPrice: 1, position: 'RANGED', role: 'support', bonds: ['远见'], garrisonsNormal: [], garrisonsGolden: [] }
      },
      items: {},
      bands: {
        华法琳: { id: 'band_bldsk', name: '华法琳', buffs: [{ key: 'prep_finish_char_bond_add_layer', bb: { layer: 2 } }] }
      }
    }, '{{卫戍协议/盟约\n|盟约=奥术\n|人数=2\n|效果=额外造成+(15+0.5×层数)%法术伤害\n|干员={{干员头像|卡达}}{{干员头像|星源}}}}');

    // 1. 仅 1 名「卡达」在场：奥术未激活(1/2)，绝不能产生「使已激活的【奥术】层数+1」叠层！
    const singleArcane = evaluateBoard({ deployed: [{ name: '卡达' }], bench: [] }, mockCatalog);
    assert.equal(singleArcane.bonds['奥术']?.active, false);
    assert.equal(singleArcane.totalExpectedMax, 0);

    // 2. 「卡达 + 星源」同场：奥术激活(2/2)，休整结束精确叠层 1+2 = +3，且公式加成自动算出来
    const dualArcane = evaluateBoard({ deployed: [{ name: '卡达' }, { name: '星源' }], stacks: { 奥术: 10 }, strategy: '华法琳' }, mockCatalog);
    assert.equal(dualArcane.bonds['奥术']?.active, true);
    assert.equal(dualArcane.bonds['奥术']?.expectedGain.prepEnd, 3);
    assert.equal(dualArcane.bonds['奥术']?.currentBonus, '+20%');
    assert.equal(dualArcane.bonds['奥术']?.projectedBonus, '+21.5%');
    assert.ok(dualArcane.strategyNotes.some(s => s.includes('华法琳') && s.includes('+4层')));

    // 3. countsHand=true（远见）：1 名在场 + 1 名在整备区也能激活！
    const handBond = evaluateBoard({ deployed: [{ name: '远见甲' }], bench: [{ name: '远见乙' }] }, mockCatalog);
    assert.equal(handBond.bonds['远见']?.active, true);

    // 4. 商店推演：在已有「卡达」时，商店「星源」排名高于普通散牌，且正确算出激活【奥术】+3层/回合 & 推荐高台格；摆渡人推荐地面格
    const cal = {
      boardTiles: [
        { id: 'g1', lane: 'front', x: 1330, y: 625, facing: 'right', priority: 100 },
        { id: 'h1', lane: 'back', x: 965, y: 765, facing: 'up', priority: 100 }
      ]
    };
    const sim = simulateTurnOptions({
      state: { deployed: [{ name: '卡达', tileId: 'h_taken' }], bench: [] },
      shop: [
        { slot: 1, name: '星源', cost: 3 },
        { slot: 2, name: '摆渡人', cost: 2 }
      ],
      credits: 6,
      places: 4,
      calibration: cal,
      catalog: mockCatalog
    });
    const xingyuan = sim.shopPlans.find(p => p.name === '星源');
    const ferryman = sim.shopPlans.find(p => p.name === '摆渡人');
    assert.deepEqual(xingyuan?.newlyActivated, ['奥术']);
    assert.equal(xingyuan?.stackDeltaMax, 3);
    assert.equal(xingyuan?.recommendedTile?.lane, 'back');
    assert.equal(ferryman?.onGain?.['坚守'], 1);
    assert.equal(ferryman?.recommendedTile?.lane, 'front');
    assert.equal(suggestPlacementForOperator(mockCatalog.operators['摆渡人'], [], cal)?.tileId, 'g1');
    const brief = formatSimulatorBrief(sim);
    assert.match(brief, /未激活盟约：奥术\(1\/2人,差1人\)/);
    assert.match(brief, /激活【奥术】/);

    // 5. primitives simulate 工具 0ms 推演
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ark-cat-'));
    try {
      const catStore = createStrongholdCatalog({ file: path.join(tmpDir, 'sp-catalog.json') });
      fs.writeFileSync(catStore.file, JSON.stringify({ __version: 1, ...mockCatalog }), 'utf8');
      const prims = createPrimitives({
        control: { async capture() { return { frameId: 1, capturedAt: Date.now(), width: 1920, height: 1080, jpeg: 'x' }; }, async apply() {} },
        observe: async () => ({ view: null, debugLines: [] }),
        catalog: catStore,
        getMatchState: () => ({ deployed: [{ name: '卡达' }], bench: [] }),
        pause: async () => {}
      });
      const simRes = await prims.execute('simulate', { add: ['星源'] });
      assert.equal(simRes.ok, true);
      assert.ok(simRes.activeBonds.includes('奥术'));
      assert.equal(simRes.totalExpectedMax, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  await check('沙盒棋盘精确同步 tracker 站位、合并实机 HUD 盟约且异常不清空盘面', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ark-sync-'));
    try {
      const liveSim = createLiveSimStore({ file: path.join(tmpDir, 'live-sim.json') });
      const tracker = createMatchTracker();
      const cardA = { id: 'ferryman', name: '摆渡人', role: 'front', factions: ['坚守', '不屈'], cost: 2 };
      const cardB = { id: 'click', name: '卡达', role: 'damage', factions: ['奥术'], cost: 2 };
      tracker.recordBuy(cardA, 1);
      tracker.recordBuy(cardB, 1);
      // 故意先部署后买的卡达，验证 placements 按真实 tileId 记录而非按买入顺序瞎配
      tracker.recordDeploy({ operator: cardB, tileId: 'h_bot_4', benchSlot: 2, facing: 'up', round: 1 });
      tracker.recordDeploy({ operator: cardA, tileId: 'g_choke_1', benchSlot: 1, facing: 'right', round: 1 });
      const snap1 = tracker.snapshot();
      assert.equal(snap1.placements.length, 2);
      assert.equal(snap1.placements.find(p => p.name === '卡达')?.tileId, 'h_bot_4');
      assert.equal(snap1.placements.find(p => p.name === '卡达')?.facing, 'up');
      assert.equal(snap1.placements.find(p => p.name === '摆渡人')?.tileId, 'g_choke_1');

      // 卖掉一个整备位干员应精准移除而非清空场上
      const cardC = { id: 'mousse', name: '慕斯', role: 'front', factions: ['维多利亚'], cost: 2 };
      tracker.recordBuy(cardC, 2);
      assert.equal(tracker.snapshot().bench.length, 1);
      tracker.recordSell({ id: 'mousse', benchSlot: 1, round: 2 });
      assert.equal(tracker.snapshot().bench.length, 0);
      assert.equal(tracker.snapshot().placements.length, 2);

      const cal = {
        boardTiles: [
          { id: 'g_choke_1', lane: 'front', x: 810, y: 625, facing: 'right', priority: 96 },
          { id: 'h_bot_4', lane: 'back', x: 1260, y: 765, facing: 'up', priority: 84 }
        ]
      };
      const publisher = createExpressLivePublisher({ liveSim, catalog: null, calibration: cal });
      // places=4 意味着实机场上已有 4 人，而 tracker 只录了 2 人（中途接管场景）
      publisher({
        round: 5, phase: 'rest', credits: 3, places: 4, shopFrozen: true,
        covenants: [{ name: '坚守', active: true, stacks: 12 }, { name: '叙拉古', active: false, stacks: null }],
        tracker: tracker.snapshot(),
        action: 'freeze'
      }, true);
      const published = liveSim.read();
      assert.equal(published.shopFrozen, true);
      assert.equal(published.boardSync.inSync, false);
      assert.equal(published.boardSync.trackedDeployed, 2);
      assert.equal(published.boardSync.expectedDeployed, 4);
      assert.equal(published.board.deployed.find(u => u.name === '卡达')?.tileId, 'h_bot_4');
      assert.ok(published.covenants.active.some(b => b.name === '坚守' && b.currentStacks === 12));

      // 启动失败/离开前台调用 publishNotice 绝不能清空原有棋盘和盟约
      liveSim.publishNotice({ active: false, source: 'express', plan: '启动失败', thought: '游戏已离开前台' });
      const afterNotice = liveSim.read();
      assert.equal(afterNotice.active, false);
      assert.equal(afterNotice.decision.plan, '启动失败');
      assert.equal(afterNotice.board.deployed.length, 2);
      assert.ok(afterNotice.covenants.active.some(b => b.name === '坚守'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('商店冻结、卖牌筹钱与带余钱准备全链路：冻结后不刷新且自动确认余钱弹窗', async () => {
    // 1. simulator.js 识别钱不够的高价值干员并给出卖牌/冻结建议
    const mockCatalog = {
      bonds: {
        奥术: { name: '奥术', isCore: false, activeCount: 2, thresholds: [2], countsHand: false, noStack: false, formula: null }
      },
      operators: {
        卡达: { name: '卡达', tier: 1, price: 2, sellPrice: 1, position: 'RANGED', role: 'damage', bonds: ['奥术'], garrisonsNormal: [], garrisonsGolden: [] },
        星源: { name: '星源', tier: 3, price: 4, sellPrice: 2, position: 'RANGED', role: 'damage', bonds: ['奥术'], garrisonsNormal: [], garrisonsGolden: [] },
        闲置牌: { name: '闲置牌', tier: 2, price: 3, sellPrice: 2, position: 'MELEE', role: 'front', bonds: [], garrisonsNormal: [], garrisonsGolden: [] }
      },
      items: {}, bands: {}
    };
    const simWithBench = simulateTurnOptions({
      state: { deployed: [{ name: '卡达' }], bench: [{ benchSlot: 1, name: '闲置牌' }] },
      shop: [{ slot: 1, name: '星源', cost: 4 }],
      credits: 2,
      places: 4,
      catalog: mockCatalog
    });
    assert.equal(simWithBench.shopPlans[0]?.acquireHint?.mode, 'sell-to-buy');
    assert.match(formatSimulatorBrief(simWithBench), /可卖整备槽1「闲置牌」/);

    const simNoBench = simulateTurnOptions({
      state: { deployed: [{ name: '卡达' }], bench: [] },
      shop: [{ slot: 1, name: '星源', cost: 4 }],
      credits: 2,
      places: 4,
      catalog: mockCatalog
    });
    assert.equal(simNoBench.shopPlans[0]?.acquireHint?.mode, 'freeze');
    assert.match(formatSimulatorBrief(simNoBench), /建议冻结商店\(freeze\)/);

    // 2. strategy + llm-advisor：存在买不起的三连/高价值卡时优先建议 freeze，冻结后禁止 refresh 且允许带余钱 ready
    const tracker = createMatchTracker();
    const pairCard = { id: 'mousse', name: '慕斯', tier: 1, role: 'front', factions: ['维多利亚'], power: 63, cost: 3 };
    tracker.recordBuy(pairCard, 1);
    tracker.recordBuy(pairCard, 1);
    const freezeView = {
      phase: 'rest', mode: 'express', round: 3, hp: 20, credits: 2, open: true, places: 3,
      shop: [{ ...pairCard, slot: 2, point: { x: 1039, y: 913 } }],
      confirmation: null, upgradeCost: 4, refreshCost: 1,
      upgradePoint: { x: 582, y: 982 }, refreshPoint: { x: 1805, y: 688 },
      freezePoint: { x: 1602, y: 689 }, toggleShopPoint: { x: 1766, y: 1005 },
      canReady: true, readyPoint: { x: 1802, y: 172 }
    };
    const planBeforeFreeze = planRestAction(freezeView, tracker, { readyEarly: true });
    assert.equal(planBeforeFreeze?.type, 'freeze');
    const candsBeforeFreeze = buildCandidates(freezeView, tracker, { readyEarly: true });
    assert.ok(candsBeforeFreeze.some(c => c.id === 'freeze'));
    assert.ok(candsBeforeFreeze.some(c => c.id === 'ready'));

    // 冻结后：没有可买牌时 planSpendRemainingCredits 不刷新；有便宜牌可买时顺手买下存钱（不刷新）
    assert.equal(planSpendRemainingCredits(freezeView, { shopFrozen: true }), null);
    const frozenWithSpare = {
      ...freezeView,
      shop: [
        { ...pairCard, slot: 2, cost: 3, point: { x: 1039, y: 913 } },
        { id: 'click', name: '卡达', tier: 1, role: 'damage', factions: ['奥术'], power: 58, cost: 2, slot: 1, point: { x: 796, y: 913 } }
      ]
    };
    const bankPlan = planRestAction(frozenWithSpare, tracker, { readyEarly: true, shopFrozen: true });
    assert.equal(bankPlan?.type, 'buy');
    assert.equal(bankPlan?.card?.name, '卡达');
    const planAfterFreeze = planRestAction(freezeView, tracker, { readyEarly: true, shopFrozen: true });
    assert.equal(planAfterFreeze?.type, 'ready');
    assert.equal(planAfterFreeze?.allowUnspent, true);
    const candsAfterFreeze = buildCandidates(freezeView, tracker, { readyEarly: true, shopFrozen: true });
    assert.equal(candsAfterFreeze.some(c => c.id === 'refresh'), false);
    assert.ok(candsAfterFreeze.some(c => c.id === 'ready' && c.plan.allowUnspent === true));

    // 3. primitives：带余钱 ready({allowUnspent:true}) 或已冻结商店时自动确认「尚有未使用资金」弹窗
    const appliedPts = [];
    let dialogOpen = false;
    const prims = createPrimitives({
      control: {
        async capture() { return { ...geometry, frameId: appliedPts.length + 1, capturedAt: Date.now(), jpeg: 'x' }; },
        async apply(_f, { from }) {
          appliedPts.push(from);
          if (from.y === 172) dialogOpen = true;
          else if (from.x > 960 && from.y === 675) dialogOpen = false;
        }
      },
      observe: async () => ({
        frame: { ...geometry, frameId: 9, capturedAt: Date.now(), jpeg: 'x' },
        view: dialogOpen
          ? { phase: 'confirm-dialog', unspentCredits: true, credits: 2, confirmPoint: { x: 1440, y: 675 }, cancelPoint: { x: 480, y: 675 } }
          : { phase: 'rest', canReady: true, credits: 2, readyPoint: { x: 1802, y: 172 } }
      }),
      isShopFrozen: () => true,
      pause: async () => {}
    });
    const r = await prims.execute('ready', {});
    assert.equal(r.ok, true);
    assert.equal(r.dismissedDialog, true);
    assert.equal(appliedPts.length, 2);
    assert.equal(appliedPts[1].x, 1440);
  });

  await check('远程干员严格优先高台（不站红门前排）且棋盘探针自动同步中途接管占位', () => {
    const tracker = createMatchTracker();
    const cal = {
      collapseShopBeforeDeploy: true,
      benchSlots: [{ slot: 1, x: 1528, y: 885 }],
      boardTiles: [
        { id: 'g_right_bot', x: 1330, y: 625, lane: 'front', facing: 'right', priority: 100 },
        { id: 'g_right_mid', x: 1310, y: 515, lane: 'front', facing: 'right', priority: 92 },
        { id: 'g_choke_2', x: 705, y: 650, lane: 'front', facing: 'right', priority: 100 },
        { id: 'h_bot_1', x: 825, y: 765, lane: 'back', facing: 'up', priority: 94 },
        { id: 'h_left_1', x: 450, y: 505, lane: 'back', facing: 'right', priority: 88 }
      ],
      openShop: {
        benchSlots: [{ slot: 1, x: 1388, y: 684 }],
        boardTiles: [{ id: 'g_open_right', x: 1225, y: 511, lane: 'front', facing: 'right', priority: 100 }]
      }
    };
    const archetto = { id: 'archetto', name: '空弦', role: 'damage', factions: ['精准', '远见'] };
    const benchUnits = new Map([[1, archetto]]);
    // 商店展开时仅有前排 g_open_right，但收起商店有高台 h_bot_1：远程空弦必须先收起商店上高台，绝不站红门前排
    const openView = {
      phase: 'rest', mode: 'express', round: 3, open: true, credits: 0, places: 5, shop: [],
      occupiedBenchSlots: [1], canReady: true,
      toggleShopPoint: { x: 1766, y: 1005 }, readyPoint: { x: 1802, y: 172 }
    };
    assert.equal(planRestAction(openView, tracker, { calibration: cal, benchUnits })?.type, 'toggle-shop');
    assert.deepEqual(buildCandidates(openView, tracker, { calibration: cal, benchUnits }).map(c => c.id), ['close-shop']);

    // 商店收起后，空弦必须落在高台 h_bot_1 而非优先级 100 的前排 g_right_bot / g_right_mid
    const closedView = { ...openView, open: false };
    const deployPlan = planRestAction(closedView, tracker, { calibration: cal, benchUnits });
    assert.equal(deployPlan?.type, 'deploy');
    assert.equal(deployPlan?.tile?.lane, 'back');
    assert.equal(deployPlan?.tile?.id, 'h_bot_1');

    // 实机棋盘探针：商店收起时精准检测占位；商店展开时镜头位移，不输出占位避免幽灵干员
    const parsedBoard = readExpressPage(geometry, {
      lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：5', 1680, 688), line('展开', 1740, 990)],
      crops: { round: '3', money: '1' },
      probes: { tile_g_choke_2: 49, tile_g_right_mid: 28, tile_h_bot_1: 0 }
    }, cal);
    assert.deepEqual(parsedBoard.occupiedBoardTiles, ['g_right_mid', 'g_choke_2']);
    const parsedOpenBoard = readExpressPage(geometry, {
      lines: [line('极速模拟', 220, 42), line('准备就绪', 1740, 160), line('剩余可放置角色：5', 1680, 575), line('收起', 1740, 990), line('刷新', 1790, 676)],
      crops: { round: '3', money: '1', refresh: '1' },
      probes: { tile_g_choke_2: 49, tile_g_right_mid: 28 }
    }, cal);
    assert.equal(parsedOpenBoard.occupiedBoardTiles, null);
    tracker.syncBoardTile({ tileId: 'g_choke_2', operator: { id: 'mousse', name: '慕斯', role: 'front', factions: ['维多利亚'] } });
    assert.equal(tracker.isTileUsed('g_choke_2'), true);
    assert.equal(tracker.snapshot().placements.find(p => p.tileId === 'g_choke_2')?.name, '慕斯');

    // 官方 Stronghold-Protocol 地图识别（若本地已同步 sp-catalog.json，验证 4×9 精确网格）
    const mockStagesCatalog = {
      stages: {
        act3autochess_m01: {
          id: 'act3autochess_m01', name: '战场#01(规程)', modes: ['mode_training_2'], equipSlots: 5,
          playerBoard: Array.from({ length: 4 }, (_, r) => Array.from({ length: 9 }, (_, c) => ({ kind: r === 3 && c === 0 ? 'blue' : 'front', id: `r${12 - r}_c${2 + c}` })))
        }
      }
    };
    const resolved = resolveStageForMatch({ catalog: mockStagesCatalog, mode: 'express' });
    assert.equal(resolved?.id, 'act3autochess_m01');
    assert.equal(resolved?.playerBoard.length, 4);
    assert.equal(resolved?.playerBoard[0].length, 9);
    assert.equal(resolved?.playerBoard[3][0].kind, 'blue');
  });

  await check('禁用卫戍插件时，其他插件继续加载', async () => {
    await host.stop();
    config.plugins.disabled.push('arknights-coop');
    await host.load({ only: ['arknights-coop', 'media-tools'] });
    await host.start();
    assert.equal(host.get('arknights-coop'), null);
    assert.ok(host.get('media-tools'));
  });
} finally {
  await host.stop();
}
console.log(`✅ ${passed} 通过 / 0 失败`);
