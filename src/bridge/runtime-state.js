// 桥接运行态（R4.7-final-6）：除 B 站以外的进程内可变状态按领域收拢。
//
// 目的：`operations.live` 不再给每个字段各写一份 `let` + getter/setter，而是统一指向
// 同一个 `runtimeState` 对象。这样控制台写入、业务读取、定时任务修改的是同一份状态，
// 不会出现“控制台改了、业务还是旧值”的双真相。
//
// 只放**进程内**运行态：模式/好友缓存/群名缓存/黑话内存库/引擎句柄/选择文件占用/
// 会话代际与并发创建/插件运行时句柄。持久化仍由各业务 store 负责（state/sessions.json、
// social-v2.json、slang.json 等）。
import { createBiliRuntimeState } from './bili-state.js';

const DEFAULT_CONTEXT_NAME_CACHE = () => ({
  groups: new Map(),
  historicalGroups: new Map(),
  groupListLoaded: false,
  privates: new Map(),
  at: 0
});

export function createBridgeRuntimeState({ mode = 'whale', contextNameCache = null } = {}) {
  return {
    // 运行模式与 DSH 就绪状态（whale 是唯一运行模式，旧值是启动迁移别名）。
    mode: {
      current: mode,
      last: mode,
      dshReady: false
    },
    // 私聊准入的好友列表缓存（refreshFriendList 填充；同步判定用）。
    access: {
      friendIds: new Set(),
      friendIdsAt: 0,
      friendListLoading: null
    },
    // 控制台展示用的群名/昵称缓存（5 分钟 TTL，由 refreshContextNames 刷新）。
    context: {
      nameCache: contextNameCache ?? DEFAULT_CONTEXT_NAME_CACHE()
    },
    // 黑话词库的内存镜像（插件启动后回填；保存仍走 slang.json）。
    slang: {
      entries: []
    },
    // 媒体/语音引擎句柄（null = 未启用或探测失败）。
    engines: {
      asr: null,
      tts: null
    },
    // 控制台原生“选择文件/文件夹”对话框占用标记（同一时刻只允许一个）。
    ui: {
      pickPathBusy: false
    },
    // 会话生命周期：代际号（reset/轮换时递增）与并发创建去重 Map。
    session: {
      epoch: 0,
      promises: new Map()
    },
    // 插件运行时句柄（main 启动后回填；退出时由 bridge 的 shutdown 别名停止）。
    plugins: {
      runtime: null
    },
    // B 站自主刷运行态（由 bili-state 模块单独维护默认值）。
    bili: createBiliRuntimeState()
  };
}
