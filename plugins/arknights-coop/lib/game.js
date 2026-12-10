import { z } from 'zod';

const counter = z.number().int().min(0).max(1_000_000);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
const role = z.enum(['front', 'damage', 'support']);
const lane = z.enum(['front', 'back']);
const route = z.enum(['line', 'economy']);
const card = z.object({ id, role, power: z.number().int().min(0).max(100) });
const offer = z.object({ id, route });
const frame = z.object({
  matchId: id,
  frameId: counter,
  round: counter,
  phase: z.enum(['strategy', 'rest', 'draft', 'battle', 'defense', 'result']),
  capturedAt: z.number().int().positive(),
  remainingMs: counter,
  credits: counter,
  shop: z.array(card.extend({ slot: counter, cost: counter })).max(12),
  bench: z.array(card).max(12),
  benchCapacity: z.number().int().min(0).max(12),
  board: z.array(z.object({ id, lane, unit: card.nullable() })).max(80),
  offers: z.array(offer).max(12).default([]),
  selectedOffer: id.nullable().default(null),
  ready: z.boolean().default(false),
  level: counter,
  upgradeCost: counter.nullable(),
  refreshCost: counter.nullable(),
  leaks: counter,
  result: z.enum(['win', 'loss']).nullable().default(null)
}).superRefine((value, ctx) => {
  const units = [...value.bench, ...value.board.flatMap(cell => cell.unit ? [cell.unit] : [])];
  const groups = [
    ['shop', value.shop.map(item => item.slot)],
    ['bench', units.map(item => item.id)],
    ['board', value.board.map(item => item.id)],
    ['offers', value.offers.map(item => item.id)]
  ];
  for (const [path, ids] of groups) {
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', path: [path], message: '目标不唯一' });
  }
  if (value.bench.length > value.benchCapacity || (value.phase === 'result') !== Boolean(value.result)) {
    ctx.addIssue({ code: 'custom', message: '状态字段不一致' });
  }
});

const MAX_FRAME_AGE_MS = 1500;
const ACTION_RESERVE_MS = 2400;
const READY_RESERVE_MS = 850;

export function parseFrame(raw) {
  return frame.parse(raw);
}

function alive(frame, now, reserve = 0) {
  const age = now - frame.capturedAt;
  return age >= 0 && age <= MAX_FRAME_AGE_MS && frame.remainingMs - age > reserve;
}

function tieAction(state, type, target = {}) {
  return { type, ...target, matchId: state.matchId, frameId: state.frameId, round: state.round, phase: state.phase };
}

export function decide(state, { now, route = 'line', refreshed = false, restDeadline = null }) {
  if (!alive(state, now, READY_RESERVE_MS)) return null;
  const room = alive(state, now, ACTION_RESERVE_MS);
  if (state.phase === 'strategy' || state.phase === 'draft') {
    if (!room || state.selectedOffer || !state.offers.length) return null;
    const offer = state.offers.find(item => item.route === route) ?? state.offers[0];
    return tieAction(state, 'choose', { offerId: offer.id, route: offer.route });
  }
  if (state.phase !== 'rest' || state.ready) return null;
  if (!room || (restDeadline !== null && restDeadline - now <= ACTION_RESERVE_MS)) {
    return state.credits === 0 ? tieAction(state, 'ready') : null;
  }

  const hasFront = state.board.some(cell => cell.unit?.role === 'front');
  const needsFront = !hasFront || state.leaks > 0;
  for (const unit of [...state.bench].sort((a, b) => (b.role === 'front') - (a.role === 'front') || b.power - a.power)) {
    const target = state.board.find(cell => cell.unit === null && cell.lane === (unit.role === 'front' ? 'front' : 'back'));
    if (target) return tieAction(state, 'deploy', { unitId: unit.id, cellId: target.id });
  }

  if (state.round >= 2 && route === 'economy' && !needsFront && state.upgradeCost !== null
    && state.credits >= state.upgradeCost) {
    return tieAction(state, 'upgrade');
  }
  if (state.bench.length < state.benchCapacity) {
    const candidates = state.shop.filter(item => item.cost <= state.credits
      && state.board.some(cell => !cell.unit && cell.lane === (item.role === 'front' ? 'front' : 'back')));
    candidates.sort((a, b) => Number(needsFront && b.role === 'front') - Number(needsFront && a.role === 'front')
      || (b.power - b.cost * 4) - (a.power - a.cost * 4) || a.slot - b.slot);
    const card = candidates[0];
    if (card) return tieAction(state, 'buy', { slot: card.slot, cardId: card.id, cost: card.cost });
  }
  if (needsFront && !refreshed && state.bench.length < state.benchCapacity
    && state.board.some(cell => cell.lane === 'front' && !cell.unit)
    && state.refreshCost !== null && state.credits >= state.refreshCost + 2) {
    return tieAction(state, 'refresh');
  }
  if (state.credits === 0) return tieAction(state, 'ready');
  if (state.upgradeCost > 0 && state.credits >= state.upgradeCost) return tieAction(state, 'upgrade');
  if (state.refreshCost > 0 && state.credits >= state.refreshCost) return tieAction(state, 'refresh');
  if (state.bench.length < state.benchCapacity) {
    const card = state.shop.filter(item => item.cost > 0 && item.cost <= state.credits)
      .sort((a, b) => b.cost - a.cost || a.slot - b.slot)[0];
    if (card) return tieAction(state, 'buy', { slot: card.slot, cardId: card.id, cost: card.cost });
  }
  return null;
}

export function samePosition(a, b) {
  return a.matchId === b.matchId && a.round === b.round && a.phase === b.phase;
}

function shopChanged(a, b) {
  return a.shop.length !== b.shop.length || a.shop.some(card => !b.shop.some(next => next.slot === card.slot && next.id === card.id));
}

export function confirmed(before, action, after) {
  if (after.matchId !== before.matchId || after.frameId <= before.frameId || after.capturedAt < before.capturedAt) return false;
  if (action.type === 'ready') return (samePosition(before, after) && after.ready)
    || (after.round === before.round && ['battle', 'defense'].includes(after.phase));
  if (action.type === 'choose') return after.round === before.round && after.selectedOffer === action.offerId;
  if (!samePosition(before, after)) return false;
  if (action.type === 'deploy') return after.board.some(cell => cell.id === action.cellId && cell.unit?.id === action.unitId)
    && !after.bench.some(unit => unit.id === action.unitId);
  if (action.type === 'upgrade') return after.level > before.level;
  if (action.type === 'refresh') return shopChanged(before, after) && after.credits <= before.credits - before.refreshCost;
  if (action.type === 'buy') {
    const card = before.shop.find(item => item.slot === action.slot && item.id === action.cardId);
    return Boolean(card && !after.shop.some(item => item.slot === action.slot && item.id === action.cardId)
      && after.credits <= before.credits - card.cost);
  }
  return false;
}

export function actionStillMatches(previous, action, latest, options) {
  if (!samePosition(previous, latest) || latest.frameId <= previous.frameId) return false;
  const candidate = decide(latest, options);
  return Boolean(candidate && Object.entries(action)
    .every(([key, value]) => key === 'frameId' || candidate[key] === value));
}
