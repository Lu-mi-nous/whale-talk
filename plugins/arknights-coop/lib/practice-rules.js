// PRTS 卫戍协议与玩法帮助。休整预算模拟同盟节奏，极速作战时长用于观察超时。
export const DEFAULT_REST_SECONDS = 70;
export const EXPRESS_ROUNDS = 9;

export function canPrepare(view, { allowUnspent = false } = {}) {
  if (view?.phase !== 'rest' || !view.canReady) return false;
  if (view.credits === 0) return true;
  return Boolean(allowUnspent && Number.isInteger(view.credits) && view.credits >= 0);
}

export function creditBlockReason(credits, { allowUnspent = false } = {}) {
  if (credits === 0) return null;
  if (allowUnspent && Number.isInteger(credits) && credits >= 0) return null;
  return credits > 0
    ? `本回合还有 ${credits} 金币，建议尽量花完；若想保留商店请先 freeze，或确认带余钱准备`
    : '需要确认本回合金币归零';
}

export function canConfirmPreparation(dialog, prepared = false, { allowUnspent = false } = {}) {
  if (dialog?.phase !== 'confirm-dialog') return false;
  if (dialog.unspentCredits) return Boolean(allowUnspent && prepared);
  return dialog.credits === 0 || (dialog.credits == null && prepared);
}

export function restBudgetMs(seconds = DEFAULT_REST_SECONDS) {
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 300) {
    throw new RangeError('每回合休整时间须为 10 到 300 秒');
  }
  return seconds * 1000;
}

export function expressBattleLimitMs(round) {
  if (!Number.isInteger(round) || round < 1 || round > EXPRESS_ROUNDS) return null;
  const seconds = [45, 45, 55, 55, 55, 70, 85, 85, 120];
  // 屏幕倒计时还包括部署与结算收益动画切换，实测第 2 回合可达 ~58 秒，统一预留 30 秒缓冲。
  return (seconds[round - 1] + 30) * 1000;
}

export function createRestDeadline(budgetMs) {
  let match = null;
  let highestRound = 0;
  let deadline = null;

  return function deadlineFor(frame) {
    if (!budgetMs || frame.phase !== 'rest' || frame.round < 1) return null;
    if (frame.matchId !== match) {
      match = frame.matchId;
      highestRound = 0;
      deadline = null;
    }
    // 同回合短暂遮挡、商店刷新、重复帧均不能再次获得时间。
    if (frame.round > highestRound) {
      highestRound = frame.round;
      deadline = frame.capturedAt + budgetMs;
    }
    return frame.round === highestRound ? deadline : null;
  };
}
