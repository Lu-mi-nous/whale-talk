import { setTimeout as delay } from 'node:timers/promises';
import { actionStillMatches, confirmed, decide, parseFrame, samePosition } from './game.js';
import { createRestDeadline } from './practice-rules.js';

function routeFor(frame, current) {
  if (frame.leaks > 0) return 'line';
  if (frame.phase === 'strategy' && frame.credits >= 6) return 'economy';
  return current;
}

export function publicStatus({ frame, route, phaseChanged }) {
  const routeName = route === 'line' ? '优先稳住防线' : '优先升调度中心';
  const labels = { strategy: '选择策略', rest: '休整', draft: '机变', battle: '作战', defense: '联防', result: '结算' };
  const label = labels[frame.phase];
  const summary = frame.result
    ? `卫戍协议已结算，本局${frame.result === 'win' ? '胜利' : '失败'}。`
    : `卫戍协议第 ${frame.round} 回合 · ${label}。目前${routeName}。`;
  return { summary, phaseChanged, round: frame.round, phase: frame.phase, result: frame.result };
}

export async function runMatch({
  adapter,
  signal,
  clock = Date.now,
  onStatus = () => {},
  onAction = () => {},
  restBudgetMs = 0,
  maxPolls = 7500
}) {
  let previous = null;
  let route = 'line';
  let refreshedRound = null;
  let applied = 0;
  const deadlineFor = createRestDeadline(restBudgetMs);
  const read = async () => {
    signal?.throwIfAborted();
    const frame = parseFrame(await adapter.observe(signal));
    signal?.throwIfAborted();
    return frame;
  };
  const wait = async () => {
    if (adapter.wait) await adapter.wait(signal);
    else await delay(200, undefined, { signal });
  };
  for (let i = 0; i < maxPolls; i++) {
    const current = await read();
    if (previous && (previous.matchId !== current.matchId || current.round < previous.round)) {
      return { status: 'stopped', reason: '对局标识或回合回退', applied };
    }
    const age = clock() - current.capturedAt;
    if (age < 0 || age > 1500 || (previous && current.frameId <= previous.frameId)) {
      await wait();
      continue;
    }
    const oldRoute = route;
    route = routeFor(current, route);
    const phaseChanged = !previous || !samePosition(previous, current) || oldRoute !== route;
    const important = !previous || Boolean(current.result) || oldRoute !== route
      || (current.phase === 'defense' && previous.phase !== 'defense' && current.leaks > 0);
    onStatus({ ...publicStatus({ frame: current, route, phaseChanged }), important });
    previous = current;
    if (current.result) return { status: current.result, applied };

    const options = {
      now: clock(), route, refreshed: refreshedRound === current.round, restDeadline: deadlineFor(current)
    };
    const action = decide(current, options);
    if (!action) {
      await wait();
      continue;
    }
    const latest = await read();
    if (!actionStillMatches(current, action, latest, { ...options, now: clock() })) {
      await wait();
      continue;
    }
    signal?.throwIfAborted();
    await adapter.apply({ ...action, frameId: latest.frameId }, latest, signal);
    const confirmationDeadline = clock() + 1800;
    let verified = false;
    for (let k = 0; k < 9; k++) {
      const after = await read();
      verified = confirmed(latest, action, after);
      if (verified || clock() >= confirmationDeadline || !samePosition(latest, after)) break;
      await wait();
    }
    if (!verified) return { status: 'stopped', reason: '客户端未确认上一步，已停手', applied };
    applied++;
    if (action.type === 'refresh') refreshedRound = current.round;
    if (action.type === 'choose') route = action.route;
    onAction(action);
  }
  return { status: 'stopped', reason: '对局超出观察时限', applied };
}
