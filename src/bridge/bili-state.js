// B 站自主刷的进程内运行态（不落盘）。
//
// 所有权边界：
// - 本对象是 `bili-memory` 内存镜像、自主刷定时器、凭据、最近观看/搜索/分享时间戳的唯一真相；
// - bridge / bili-bootstrap / bili-runtime / 控制台 live 都读写同一个对象，
//   不再各自持有同名 `let`（历史上三处 `live` 包装容易漂移成两份真相）；
// - 真正需要持久化的观看偏好仍在 `state/bili-memory.json`，由 bili 插件负责落盘；
//   本模块不写磁盘，也不包含群聊上下文（那些属于 socialV2）。
//
// 不放入本对象：`biliBrowseState` / `biliInfoCache`（控制台按会话域读取，暂留 bridge sessions 域）、
// `asrEngine`（入站语音与 B 站共用）、`ttsEngine`（插件运行时能力）。

const DEFAULT_AUTH = Object.freeze({ cookie: '', loaded: false, reason: '未初始化' });

/** 创建一份新的 B 站运行态；可传 overrides 便于测试或启动恢复。 */
export function createBiliRuntimeState(overrides = {}) {
  return {
    mem: null,
    timer: null,
    lastBrowseAt: 0,
    nextDelay: 0,
    scheduledAt: 0,
    browsing: false,
    lastWatch: null,
    auth: { ...DEFAULT_AUTH },
    lastSearchKeyword: '',
    lastShareAt: 0,
    ...overrides
  };
}
