import { runMatch } from './session.js';

const front = { id: 'unit-a', role: 'front', power: 65 };
const empty = { id: 'f1', lane: 'front', unit: null };
const base = {
  matchId: 'demo',
  remainingMs: 18000,
  round: 1,
  phase: 'rest',
  credits: 6,
  shop: [],
  bench: [],
  benchCapacity: 4,
  board: [empty, { id: 'b1', lane: 'back', unit: null }],
  level: 1,
  upgradeCost: 2,
  refreshCost: 1,
  leaks: 0
};

export const demoSteps = [
  { frame: { phase: 'strategy', offers: [{ id: 'opening-economy', route: 'economy' }, { id: 'opening-line', route: 'line' }] }, expect: 'choose' },
  { frame: { selectedOffer: 'opening-economy', shop: [{ ...front, slot: 1, cost: 2 }] }, expect: 'buy' },
  { frame: { credits: 4, bench: [front] }, expect: 'deploy' },
  { frame: { credits: 4, upgradeCost: 4, board: [{ ...empty, unit: front }] }, expect: 'upgrade' },
  { frame: { credits: 0, level: 2, board: [{ ...empty, unit: front }] }, expect: 'ready' },
  { frame: { phase: 'battle', selectedOffer: 'opening-economy' } },
  { frame: { phase: 'defense' } },
  { frame: { phase: 'draft', round: 2, leaks: 1, offers: [{ id: 'draft-line', route: 'line' }] }, expect: 'choose' },
  { frame: { round: 2, ready: true, selectedOffer: 'draft-line', leaks: 1 } },
  { frame: { phase: 'result', round: 2, result: 'win' } }
];

export function replay(steps = demoSteps, overrides = {}) {
  let cursor = 0;
  let frameId = 0;
  let capturedAt = 1_000_000;
  const statuses = [];
  const actions = [];
  const adapter = {
    observe() {
      const step = steps.at(cursor) ?? steps.at(-1);
      capturedAt += 10;
      return { ...base, ...step.frame, frameId: ++frameId, capturedAt };
    },
    apply(action) {
      const step = steps[cursor];
      if (step?.expect !== action.type) throw new Error(`回放动作不符，预期 ${step?.expect ?? '等待'}，实际 ${action.type}`);
      if (step.confirm !== false) cursor++;
    },
    wait() {
      if (steps[cursor] && !steps[cursor].expect && cursor + 1 < steps.length) cursor++;
      capturedAt += 220;
    }
  };
  return runMatch({
    adapter,
    clock: () => capturedAt,
    maxPolls: 100,
    onStatus: value => { if (value.phaseChanged) statuses.push(value); },
    onAction: value => actions.push(value.type),
    ...overrides
  }).then(result => ({ ...result, actions, statuses }));
}
