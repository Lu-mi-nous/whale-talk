// R3-2 社交调度服务：唤醒优先级、合并窗口、忙碌暂存、熔断、启动补投收敛与定时器清理。
import { createSocialService, resolveStartupBackfillTarget, isProactiveSessionStale } from '../src/social-service.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

function makeService(overrides = {}) {
  const conversations = new Map();
  const state = (key, patch = {}) => {
    const st = {
      pendingWakeTimer: null,
      pendingWakeReason: null,
      sleepTimer: null,
      replyCheckTimer: null,
      proactiveTimer: null,
      pendingWakeReasons: [],
      wakeConfig: { batchWindowMs: 8000 },
      recentMessages: [],
      ...patch
    };
    conversations.set(key, st);
    return st;
  };
  const timers = [];
  const cleared = [];
  const wakes = [];
  const queued = [];
  const activity = [];
  const logs = [];
  let paused = false;
  let mode = 'whale';
  let nowMs = 1_700_000_000_000;
  const service = createSocialService({
    cfg: {
      socialV2: {
        enabled: true,
        autoReplyCheckMs: 30000,
        proactive: { enabled: false },
        ...(overrides.cfg || {})
      }
    },
    socialV2: {
      get paused() { return paused; },
      conversations
    },
    getState: (key) => conversations.get(key) || state(key),
    getMode: () => mode,
    isSessionAllowed: () => overrides.allowed !== false,
    isBusy: () => overrides.busy === true,
    isFused: () => overrides.fused === true,
    isUsageDisabled: (key) => typeof overrides.usageDisabled === 'function' ? overrides.usageDisabled(key) : overrides.usageDisabled === true,
    queuePendingWakeReason: (st, key, reason, seq) => {
      queued.push({ key, reason, seq });
      st.pendingWakeReasons.push({ reason, seq });
    },
    ensureWakeable: () => {},
    sendWakePrompt: async (key, reason) => { wakes.push({ key, reason }); },
    appendActivity: (line) => activity.push(line),
    log: (...args) => logs.push(args.join(' ')),
    now: () => nowMs,
    random: () => (overrides.random !== undefined ? overrides.random : 0.5),
    setTimer: (fn, ms) => {
      const t = { fn, ms, unref() {} };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => { cleared.push(t); }
  });
  return {
    service, conversations, state, timers, cleared, wakes, queued, activity, logs,
    setPaused: (v) => { paused = v; },
    setMode: (m) => { mode = m; },
    setNow: (v) => { nowMs = v; }
  };
}

console.log('── 1. 唤醒窗口与优先级 ──');
{
  const t = makeService();
  const st = t.state('group:1');
  t.service.scheduleWake('group:1', 'anyMessage');
  check('普通唤醒使用批处理窗口', t.timers.length === 1 && t.timers[0].ms === 8000);
  check('写入待唤醒原因', st.pendingWakeReason === 'anyMessage');

  t.service.scheduleWake('group:1', 'atMention');
  check('合并窗口内只保留一个定时器', t.timers.length === 1);
  check('高优先级原因覆盖低优先级', st.pendingWakeReason === 'atMention');

  const t2 = makeService();
  const st2 = t2.state('group:2');
  t2.service.scheduleWake('group:2', 'atMention');
  check('高优先级窗口缩短到 1.5s', st2.pendingWakeTimer?.ms === 1500 && t2.timers[0].ms === 1500);
}

console.log('\n── 2. 忙碌 / 熔断 / 暂停 ──');
{
  const busy = makeService({ busy: true });
  busy.state('group:1', { lastUnreadSeq: 9 });
  busy.service.scheduleWake('group:1', 'question');
  check('忙碌时暂存原因', busy.queued.length === 1 && busy.queued[0].reason === 'question');
  check('忙碌时不创建唤醒定时器', busy.timers.length === 0);

  const fused = makeService({ fused: true });
  fused.state('group:1');
  fused.service.scheduleWake('group:1', 'atMention');
  check('熔断时跳过唤醒', fused.timers.length === 0 && fused.activity.some((x) => x.includes('熔断')));
  check('熔断不写待唤醒原因', fused.conversations.get('group:1').pendingWakeReason === null);

  const paused = makeService();
  paused.state('group:1');
  paused.setPaused(true);
  paused.service.scheduleWake('group:1', 'question');
  check('暂停时跳过唤醒', paused.timers.length === 0);
}

console.log('\n── 3. 回复检查 / 睡眠 / 清理 ──');
{
  const t = makeService();
  const st = t.state('group:1', { recentMessages: [{ isSelf: true, text: '在吗？', time: 1_700_000_000_000 - 1000 }] });
  t.service.scheduleReplyCheck('group:1');
  check('提问后回复检查延长 1.5 倍', t.timers[0].ms === 45000);
  check('写入 replyCheckTimer', !!st.replyCheckTimer);

  const t2 = makeService();
  t2.state('group:1', { wakeConfig: { sleepUntil: new Date(1_700_000_060_000).toISOString() } });
  t2.service.setupSleepTimer('group:1');
  check('有限睡眠设置定时器', t2.timers[0].ms === 60000);

  const t3 = makeService();
  const st3 = t3.state('group:1', { pendingWakeReason: 'x', pendingWakeReasons: [{ reason: 'x' }] });
  st3.pendingWakeTimer = { unref() {} };
  st3.sleepTimer = { unref() {} };
  st3.replyCheckTimer = { unref() {} };
  st3.proactiveTimer = { unref() {} };
  t3.service.clearTimers('group:1');
  check('清理四类定时器与待唤醒原因', t3.cleared.length === 4 && st3.pendingWakeReason === null
    && st3.pendingWakeReasons.length === 0);

  // T1：回复检查只在「确实有新消息」时唤醒，避免无人接话时白烧一次模型调用。
  {
    const t4 = makeService();
    t4.state('group:1');
    t4.service.scheduleReplyCheck('group:1');
    t4.timers.at(-1).fn();
    check('T1 回复检查：无新消息不唤醒', t4.wakes.length === 0 && t4.logs.some((l) => l.includes('无新消息')));

    const t5 = makeService();
    const st5 = t5.state('group:1');
    t5.service.scheduleReplyCheck('group:1');
    st5.unread = [{ seq: 1, time: 1_700_000_000_000 }];
    t5.timers.at(-1).fn();
    check('T1 回复检查：有新消息唤醒一次', t5.wakes.length === 1 && t5.wakes[0].reason === 'replyCheck');

    const t6 = makeService();
    const st6 = t6.state('group:1');
    t6.service.scheduleReplyCheck('group:1');
    st6.unread = [{ seq: 1, time: 1_699_999_999_000 }];
    t6.timers.at(-1).fn();
    check('T1 回复检查：排程前的旧未读不算新消息', t6.wakes.length === 0);

    const t7 = makeService();
    const st7 = t7.state('group:1');
    t7.service.scheduleReplyCheck('group:1');
    st7.unread = [{ seq: 1, time: 1_700_000_000_001 }];
    st7.pendingWakeTimer = { unref() {} };
    t7.timers.at(-1).fn();
    check('T1 回复检查：已有待处理唤醒时跳过（不双重唤醒）',
      t7.wakes.length === 0 && t7.logs.some((l) => l.includes('已有待处理唤醒')));
  }
}

console.log('\n── 4. 主动检查开关与久未活跃护栏 ──');
{
  const nowMs = 1_700_000_000_000;
  const fresh = { seq: 101, time: nowMs - 60_000, text: '这条是刚来的消息' };
  const off = makeService();
  off.state('group:1', { lastIncomingAt: nowMs - 60_000, unread: [fresh] });
  off.service.scheduleProactiveCheck('group:1');
  check('主动检查关闭时不设定时器', off.timers.length === 0);

  const on = makeService({ cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 120000 } } });
  const active = on.state('group:1', { lastIncomingAt: nowMs - 60_000, unread: [fresh] });
  on.service.scheduleProactiveCheck('group:1');
  check('主动检查开启且近期活跃时设定时器', on.timers.length === 1 && on.timers[0].ms === 90000);
  active.wakeConfig.lastWakeAt = nowMs - 30_000;
  active.answeredSeqs = [fresh.seq];
  on.timers[0].fn();
  check('定时器等待期间请求已处理，到点跳过且停止续排', on.wakes.length === 0 && on.timers.length === 1);
  const historyOnly = on.state('group:9', {
    lastIncomingAt: nowMs - 60_000, unread: [], recentMessages: [fresh], answeredSeqs: [fresh.seq]
  });
  on.service.scheduleProactiveCheck('group:9');
  check('历史里仍有旧请求时不安排主动机会', !historyOnly.proactiveTimer && on.timers.length === 1);

  // 必须拦截：空会话（无入站记录）、超过 maxIdleMs（默认 24h）会话、以及手动停用会话均不安排定时器
  const staleEmpty = makeService({ cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000 } } });
  staleEmpty.state('private:9100000010', { lastIncomingAt: 0, recentMessages: [] });
  staleEmpty.service.scheduleProactiveCheck('private:9100000010');
  check('必须拦截：无历史入站消息的空会话不安排主动检查', staleEmpty.timers.length === 0);

  const staleOld = makeService({ cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000, maxIdleMs: 24 * 3600_000 } } });
  staleOld.state('private:9100000002', { lastIncomingAt: nowMs - 36 * 3600_000, unread: [{ ...fresh, time: nowMs - 36 * 3600_000 }] });
  staleOld.service.scheduleProactiveCheck('private:9100000002');
  check('必须拦截：超过 maxIdleMs（36h > 24h）的静默会话不安排主动检查', staleOld.timers.length === 0);

  const disabled = makeService({
    cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000 } },
    usageDisabled: true
  });
  disabled.state('private:9100000002', { lastIncomingAt: nowMs - 60_000, unread: [fresh] });
  disabled.service.scheduleProactiveCheck('private:9100000002');
  check('必须拦截：手动停用会话不安排主动检查', disabled.timers.length === 0);

  // 必须拦截：原本活跃排了定时器，但在等待期间超过 maxIdleMs，到点后暂停且不再续排
  const turnsStale = makeService({
    cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000, idleThresholdMs: 60000, maxIdleMs: 3600_000, probability: 1 } },
    random: 0.01
  });
  turnsStale.state('group:2', { lastIncomingAt: nowMs - 1800_000, unread: [{ ...fresh, time: nowMs - 1800_000 }] });
  turnsStale.service.scheduleProactiveCheck('group:2');
  check('原本活跃会话先安排一次定时器', turnsStale.timers.length === 1);
  turnsStale.setNow(nowMs + 3600_000); // 此时距 lastIncomingAt 已 1.5h > 1h
  turnsStale.timers[0].fn();
  check('到点已超 maxIdleMs 时不唤醒且停止续排', turnsStale.wakes.length === 0 && turnsStale.timers.length === 1
    && turnsStale.logs.some((l) => l.includes('长期无消息')));

  // 必须放行：有未过期 pendingThoughts 即使久未发言也保留主动检查；maxIdleMs=0 关闭上限也放行
  const withThought = makeService({
    cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000, idleThresholdMs: 60000, maxIdleMs: 3600_000, probability: 1 } },
    random: 0.01
  });
  withThought.state('group:3', {
    lastIncomingAt: nowMs - 48 * 3600_000,
    pendingThoughts: [{ text: '记得问结果', expiresAt: nowMs + 3600_000 }]
  });
  withThought.service.scheduleProactiveCheck('group:3');
  check('必须放行：有未过期 pendingThoughts 时仍安排主动检查', withThought.timers.length === 1);
  withThought.timers[0].fn();
  check('必须放行：有 pendingThoughts 到点可触发 proactiveCheck', withThought.wakes.length === 1 && withThought.wakes[0].reason === 'proactiveCheck');

  check('isProactiveSessionStale: maxIdleMs=0 时不拦截空会话',
    isProactiveSessionStale({ st: { lastIncomingAt: 0 }, cfg: { socialV2: { proactive: { maxIdleMs: 0 } } }, now: nowMs }).stale === false);

  // 必须拦截：超过 unreadMaxAgeMs（30 分钟）的旧未读不再安排主动机会（2026-12-08 01:33 事故复现）
  const staleUnread = makeService({
    cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000, idleThresholdMs: 60000, unreadMaxAgeMs: 1800_000, probability: 1 } },
    random: 0.01
  });
  staleUnread.state('group:4', {
    lastIncomingAt: nowMs - 78 * 60_000,
    wakeConfig: { lastWakeAt: nowMs - 204 * 60_000 },
    unread: [{ seq: 5152, sender: 'codex', text: '[图片]', time: nowMs - 78 * 60_000 }]
  });
  staleUnread.service.scheduleProactiveCheck('group:4');
  check('必须拦截：超过 unreadMaxAgeMs（78min > 30min）的旧未读不安排主动检查', staleUnread.timers.length === 0);

  // 必须放行：unreadMaxAgeMs=0 时不限制未读年龄
  const unlimitedUnread = makeService({
    cfg: { proactive: { enabled: true, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000, idleThresholdMs: 60000, unreadMaxAgeMs: 0, probability: 1 } },
    random: 0.01
  });
  unlimitedUnread.state('group:5', {
    lastIncomingAt: nowMs - 78 * 60_000,
    wakeConfig: { lastWakeAt: nowMs - 204 * 60_000 },
    unread: [{ seq: 5152, sender: 'codex', text: '[图片]', time: nowMs - 78 * 60_000 }]
  });
  unlimitedUnread.service.scheduleProactiveCheck('group:5');
  check('必须放行：unreadMaxAgeMs=0 时旧未读仍可安排主动检查', unlimitedUnread.timers.length === 1);
}

console.log('\n── 5. 启动补投收敛（真实故障复现：2026-11-18 潜水群积压闲聊不得群发唤醒）──');
{
  const nowMs = 1_700_000_000_000;
  // 必须拦截：潜水群/活跃群只有普通群友闲聊未读，wakeSeqAt=0，无未答直呼
  const passiveDiving = {
    wakeConfig: { mode: 'diving', triggers: { anyMessage: false }, lastWakeAt: nowMs - 600_000 },
    lastActionAt: nowMs - 590_000,
    wakeSeqAt: 0,
    answeredSeqs: [],
    pendingWakeReasons: [],
    unread: [
      { seq: 101, sender: '群友甲', text: '今天吃什么', plain: '今天吃什么', isSelf: false, time: nowMs - 120_000 },
      { seq: 102, sender: '群友乙', text: '[图片]', plain: '[图片]', isSelf: false, time: nowMs - 60_000 }
    ]
  };
  check('必须拦截：潜水群普通闲聊未读不触发启动补投',
    resolveStartupBackfillTarget({ key: 'group:1000000007', st: passiveDiving, now: nowMs }) === null);

  // 必须拦截：已过期的旧 @（超过 directMaxAgeMs 30 分钟）不再补投
  const expiredAt = {
    wakeConfig: { mode: 'diving' },
    wakeSeqAt: 0,
    answeredSeqs: [],
    unread: [{ seq: 10, sender: '甲', text: '@小鲸 在吗', plain: '@小鲸 在吗', atSelf: true, isSelf: false, time: nowMs - 3600_000 }]
  };
  check('必须拦截：超过 30 分钟的过期 @ 不触发启动补投',
    resolveStartupBackfillTarget({ key: 'group:100002013', st: expiredAt, now: nowMs }) === null);

  // 必须拦截：已答复过的 @（在 answeredSeqs 中）不再重复补投
  const answeredAt = {
    wakeConfig: { mode: 'diving' },
    wakeSeqAt: 0,
    answeredSeqs: [15],
    unread: [{ seq: 15, sender: '甲', text: '@小鲸 早上好', plain: '@小鲸 早上好', atSelf: true, isSelf: false, time: nowMs - 30_000 }]
  };
  check('必须拦截：已答复的 @ 不重复触发启动补投',
    resolveStartupBackfillTarget({ key: 'group:100002013', st: answeredAt, now: nowMs }) === null);

  // 必须放行：群聊未读含新鲜未答 @ → 升级为 atMention 补投
  const freshAt = {
    wakeConfig: { mode: 'diving' },
    wakeSeqAt: 0,
    answeredSeqs: [],
    unread: [{ seq: 20, sender: '甲', text: '@小鲸 帮我看下', plain: '@小鲸 帮我看下', atSelf: true, isSelf: false, time: nowMs - 20_000 }]
  };
  const rAt = resolveStartupBackfillTarget({ key: 'group:100002015', st: freshAt, now: nowMs });
  check('必须放行：群聊新鲜未答 @ 以 atMention 补投', rAt?.reason === 'atMention' && rAt?.seq === 20);

  // 必须放行：群聊未读含新鲜未答 pokeSelf → 以 pokeSelf 补投
  const freshPoke = {
    wakeConfig: { mode: 'diving' },
    wakeSeqAt: 0,
    answeredSeqs: [],
    unread: [{ seq: 21, sender: '乙', text: '[拍一拍] 乙 捏了捏 你', isSelf: false, poke: { targetIsSelf: true }, time: nowMs - 15_000 }]
  };
  const rPoke = resolveStartupBackfillTarget({ key: 'group:100002015', st: freshPoke, now: nowMs });
  check('必须放行：群聊新鲜戳自己以 pokeSelf 补投', rPoke?.reason === 'pokeSelf' && rPoke?.seq === 21);

  // 必须放行：私聊含新鲜未答消息 → 以 private 补投；过期私聊拦截
  const freshDm = {
    wakeConfig: { mode: 'active' },
    wakeSeqAt: 0,
    answeredSeqs: [],
    unread: [{ seq: 5, sender: '好友', text: '在不在', isSelf: false, time: nowMs - 10_000 }]
  };
  const rDm = resolveStartupBackfillTarget({ key: 'private:1000000000', st: freshDm, now: nowMs });
  check('必须放行：私聊新鲜未读以 private 补投', rDm?.reason === 'private' && rDm?.seq === 5);

  // 必须放行：重启前确实在途未收尾的回合（wakeSeqAt > 0 且 lastActionAt < lastWakeAt）
  const interruptedTurn = {
    wakeConfig: { mode: 'diving', lastWakeAt: nowMs - 12_000 },
    lastActionAt: nowMs - 500_000,
    wakeSeqAt: 88,
    answeredSeqs: [],
    unread: [{ seq: 88, sender: '丙', text: '大肥鱼今天真安静', isSelf: false, time: nowMs - 15_000 }]
  };
  const rInterrupted = resolveStartupBackfillTarget({ key: 'group:1000000002', st: interruptedTurn, now: nowMs });
  check('必须放行：重启前在途未完成回合以 startupBackfill 恢复',
    rInterrupted?.reason === 'startupBackfill' && rInterrupted?.seq === 88);

  // 端到端 scheduleStartupBackfill：4 个闲聊群 + 1 个未答 @ 群，只调度那 1 个群
  const mix = makeService();
  mix.state('group:9100000001', { ...passiveDiving });
  mix.state('group:1000000002', { ...passiveDiving });
  mix.state('group:1000000007', { ...passiveDiving });
  mix.state('group:100002013', { ...freshAt });
  mix.service.scheduleStartupBackfill();
  check('批量启动补投：4 个群仅调度真正有未答 @ 的 1 个群', mix.timers.length === 1 && mix.timers[0].ms === 6000);
  mix.timers[0].fn();
  check('批量启动补投：到点以高优先级 atMention 进入唤醒窗口',
    mix.conversations.get('group:100002013').pendingWakeReason === 'atMention'
    && mix.conversations.get('group:9100000001').pendingWakeReason === null
    && mix.conversations.get('group:1000000007').pendingWakeReason === null);
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
