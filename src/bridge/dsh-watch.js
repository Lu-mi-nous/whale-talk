// DSH 可用性探活与恢复（从 bridge.js 抽出）。
// 只负责 5 秒轮询和恢复时的窄回调；dshReady / currentMode / lastMode 仍由 bridge 持有。
// 另带一个**回合看门狗**：DSH 事件流偶尔丢 turn/end（网络抖动/流停滞），回合态永远不释放，
// 会话从此一直「繁忙」，@ 全部排队——2026-11-04 实测一个回合挂了 15+ 分钟，3 条 @ 没人回。
// 看门狗在回合超过 staleTurnMs 后强制释放该会话的回合态并触发一次补发唤醒。
export function createDshWatch({
  api,
  refreshMode,
  getDshReady,
  setDshReady,
  getCurrentMode,
  setLastMode,
  getSocialV2 = () => null,
  setupSleepTimerV2,
  scheduleProactiveCheckV2,
  scheduleStartupBackfillV2,
  flushQueue,
  startSentSweep,
  getTurnStarts = null,
  getSessionMap = null,
  onStuckTurn = null,
  staleTurnMs = 15 * 60 * 1000,
  failThreshold = 2,
  log = () => {},
  intervalMs = 5000
} = {}) {
  let started = false;
  let inFlight = null;
  let consecutiveFailures = 0;
  // 启动补投只在桥接进程首次连上 DSH 时执行一次；运行中 DSH 瞬时抖动/重连走 flushQueue，
  // 绝不能重跑全量补投把其它正在潜水的群同时叫醒（2026-11-18 实测跨群同醒真因之一）。
  let startupBackfillDone = false;
  const maxFailures = Math.max(1, Math.round(Number(failThreshold) || 2));

  function sweepStuckTurns(now = Date.now()) {
    if (typeof getTurnStarts !== 'function' || typeof onStuckTurn !== 'function') return;
    for (const [sessionId, startedAt] of getTurnStarts()) {
      const age = now - Number(startedAt);
      if (!(age >= staleTurnMs)) continue;
      let key = null;
      if (typeof getSessionMap === 'function') {
        for (const [k, sid] of Object.entries(getSessionMap() || {})) {
          if (sid === sessionId) { key = k; break; }
        }
      }
      if (!key) continue;
      try {
        onStuckTurn(key, sessionId, age);
      } catch (error) {
        log(`[whale] ${key} 卡住回合强制释放失败: ${error?.message ?? error}`);
      }
    }
  }

  async function runCheckDsh() {
    let ok = false;
    try {
      await api.host.describe({});
      ok = true;
    } catch {}
    if (ok) {
      consecutiveFailures = 0;
      await refreshMode();
      if (!getDshReady()) {
        setDshReady(true);
        setLastMode(getCurrentMode());
        log(`DSH 已就绪（模式: ${getCurrentMode()}）`);
        if (getCurrentMode() === 'whale') {
          for (const key of (getSocialV2()?.conversations?.keys?.() || [])) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('桥接模式已确定为 whale，恢复有限睡眠定时器');
          if (!startupBackfillDone) {
            startupBackfillDone = true;
            scheduleStartupBackfillV2();
          }
        }
        try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
        startSentSweep();
      }
      sweepStuckTurns();
    } else {
      consecutiveFailures += 1;
      if (getDshReady() && consecutiveFailures >= maxFailures) {
        setDshReady(false);
        log(`⚠️ DSH 连续 ${consecutiveFailures} 次探活失败（重启中？），QQ 消息将入队等待`);
      }
    }
  }

  function checkDsh() {
    if (inFlight) return inFlight;
    inFlight = runCheckDsh().finally(() => { inFlight = null; });
    return inFlight;
  }

  function start() {
    if (started) return;
    started = true;
    checkDsh();
    setInterval(checkDsh, Math.max(1000, Number(intervalMs) || 5000));
  }

  return { start, checkDsh, sweepStuckTurns };
}
