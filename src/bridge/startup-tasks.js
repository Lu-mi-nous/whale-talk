// 桥接启动后的后台任务预热（从 bridge.js main() 抽出）。
// 只负责调度启动与首轮预热；失败只记日志，不影响主流程。
export function startBridgeBackgroundTasks({
  cfg = {},
  log = () => {},
  startTokenUsageScheduler = () => {},
  syncStickerLibrary = async () => {},
  refreshFriendList = async () => new Set(),
  taskService = null,
  friendListTtlMs = 300000
} = {}) {
  // Token 用量统计：启动 30 秒后先算一次，之后每小时检查（跨天或超 6 小时才真算）。
  try {
    startTokenUsageScheduler();
  } catch (error) {
    log(`[Token] 调度启动失败（不影响桥接）：${error?.message ?? error}`);
  }

  // 预热表情库：启动时同步一次 QQ 收藏表情，失败不阻塞。
  if (cfg.socialV2?.sticker?.enabled !== false) {
    syncStickerLibrary(true).catch((error) => log('启动预热表情库失败:', error?.message ?? error));
  }

  // 预热好友列表：私聊准入 'friends' 模式需要它；启动时拉一次，之后周期刷新。
  if ((cfg.allow?.privateMode ?? 'list') === 'friends') {
    refreshFriendList({ force: true })
      .then((ids) => log(`[私聊准入] 好友列表已加载：${ids.size} 人（策略 friends：好友自动放行，非好友仍需白名单）`))
      .catch(() => {});
    taskService?.define?.('friendListRefresh', {
      everyMs: friendListTtlMs,
      run: () => refreshFriendList({ force: true })
    });
    taskService?.start?.('friendListRefresh');
  }
}
