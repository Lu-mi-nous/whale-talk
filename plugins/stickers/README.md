# 表情包插件（stickers）

表情库同步、按语境推荐、群友收藏、删除与备注。

## 目录

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 插件声明：id / 配置路径 `socialV2.sticker` / 权限 / 控制台卡片 |
| `index.js` | 暴露 lib/pick 能力 + 启动日志 + 控制台卡片 |
| `lib/sticker-lib.js` | 表情库索引、同步合并、备注、删除、收藏、缓存图写盘、提示词片段 |
| `lib/sticker-pick.js` | 按语境挑选并轮换候选 |
| `config.reference.js` | 配置字段清单（可读版） |

## 谁在用它

- `src/sticker-service.js`（服务层，仍留核心）：同步/列表/备注/删除/收藏；
- `src/bridge.js`：挑选候选、提示词、缓存图、使用计数；
- MCP 工具（`qq_list_stickers` / `qq_send_sticker` / `qq_collect_sticker` 等）走 HTTP；
- 控制台 11 卡。

插件缺席：`src/stickers-api.js` 网关降级（读取给空值、`writeStickerCacheImage` 抛错），
桥接照常启动，表情功能等同关闭。

## 配置（`config.json` → `socialV2.sticker`）

```jsonc
{
  "enabled": true,
  "syncTtlMs": 60000,
  "maxListCount": 100,
  "syncLimit": 500,
  "includeInPrompt": true,
  "promptMaxStickers": 8,
  "autoNudge": true,
  "autoNudgeProbability": 0.15,
  "autoNudgeMinGapMs": 180000,
  "autoNudgeMaxPerHour": 6,
  "autoNudgeCandidates": 3,
  "collect": { "enabled": true, "maxPerMinute": 2, "maxPerHour": 10, "maxUploadBytes": 4194304 },
  "readLocalCache": true
}
```

- 表情库与图片库是两套存储：表情在 `state/stickers.json` + 缓存目录，图片在 `state/image-lib/`；
- 删除表情有独立的三道防线（服务层），插件化不改这些约束。
- `maxListCount` 是工具单次**展示**条数上限；`syncLimit` 是一次向 QQ 拉取收藏的条数上限（默认 500）。
  两者都不是 QQ 收藏容量——QQ 收藏容量由账号决定，不要据列表 `total` 判断“收藏满了”。
- `autoNudge` 决定是否自动提供候选。每轮最多三张，近期少用且符合语境的表情也能入选。缺少合适候选时，模型可以只回文字。
- 同一会话最近发过的六张从自动候选中排除，投递前再核对。明确指定重发时，取本轮实际请求里的表情名称、标识或引用核对。
- 备注、用法和本地标签都可作为挑图依据。一张图可有多个用途。只写角色名或“表情包”的记录需要先看图、补用途，才会进入对应语境的候选。
