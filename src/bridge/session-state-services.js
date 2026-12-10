// R4.7-final-4：bridge 的会话/上下文状态服务装配。
//
// 会话归属历史、记忆断层和上下文超限恢复器共享启动期状态与日志依赖，
// 统一在这里创建；bridge 只注入运行态回调。
import { createJsonStore } from '../state/store.js';
import { createSessionHistory } from '../session-history.js';
import { createSessionGap } from '../session-gap.js';
import { createContextRecovery } from '../context-recovery.js';

export function createSessionsStore({ stateFile, log = () => {} }) {
  const sessionsStateStore = createJsonStore({
    file: stateFile,
    version: 1,
    defaults: () => ({ sessions: {}, sessionMeta: {} }),
    log: (m) => log(m)
  });
  const state = { sessions: {}, sessionMeta: {} };
  function loadState() {
    const loaded = sessionsStateStore.read();
    state.sessions = (loaded && loaded.sessions && typeof loaded.sessions === 'object')
      ? loaded.sessions
      : {};
    state.sessionMeta = (loaded && loaded.sessionMeta && typeof loaded.sessionMeta === 'object')
      ? loaded.sessionMeta
      : {};
    return state;
  }
  function saveState() {
    sessionsStateStore.write(state);
  }
  return { state, loadState, saveState, sessionsStateStore };
}

export function createBridgeSessionStateServices({
  stateFile,
  sessionHistoryFile,
  contextDir,
  stateSessions,
  sessionGapFile,
  rotateSession,
  buildWakePrompt,
  deliverPrompt,
  notifyOwnerOfError,
  appendActivity,
  log
}) {
  const storeBundle = stateFile ? createSessionsStore({ stateFile, log }) : null;
  if (storeBundle) storeBundle.loadState();
  const effectiveSessions = storeBundle ? storeBundle.state.sessions : stateSessions;
  const sessionHistory = createSessionHistory({ file: sessionHistoryFile, log });
  sessionHistory.adoptCurrent(effectiveSessions);
  sessionHistory.backfillFromContext(contextDir);
  const sessionGap = createSessionGap({ file: sessionGapFile, log });
  const contextRecovery = createContextRecovery({
    rotateSession,
    buildWakePrompt,
    deliverPrompt,
    notifyOwnerOfError,
    appendActivity,
    log,
    cooldownMs: 30 * 60 * 1000,
    retryDelayMs: 1000
  });
  return {
    ...(storeBundle ? { state: storeBundle.state, loadState: storeBundle.loadState, saveState: storeBundle.saveState } : {}),
    sessionHistory,
    sessionGap,
    contextRecovery
  };
}
