# 黑话插件（slang）

按群批量提取黑话候选，已确认词条用于聊天提示。候选词可在控制台勾选后研究释义。

## 目录

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 插件声明：id / 配置路径 `slang` / 权限 / 控制台卡片 |
| `index.js` | 暴露 learner 能力 + 启动日志 + 控制台卡片 |
| `lib/slang-learner.js` | 库读写、候选条目、抽取/研究提示词、JSON 解析、注入片段 |
| `config.reference.js` | 配置字段清单（可读版） |

## 谁在用它

- `src/slang-service.js` 编排候选提取和词义研究，并给唤醒提示提供已确认词条。
- MCP 工具 `qq_slang_query` / `qq_slang_submit` 走 HTTP；
- 控制台 02 卡（黑话库、批量确认/拒绝、清空、抽取/研究按钮）。

插件缺席：`src/slang-api.js` 网关降级（`loadSlang=[]`、写操作跳过、提示词为空串），
桥接照常启动，黑话学习与注入等同关闭。

## 配置（`config.json` → `slang`）

```jsonc
{
  "enabled": true,
  "extractMinMessages": 25,
  "extractCooldownMs": 0,
  "extractMaxWaitMs": 600000,
  "inferenceThresholds": [2, 4, 8],
  "injectMax": 8,
  "learnerPreset": "qq-chat",
  "workspaceTitle": "QQ 黑话学习",
  "autoResearch": false
}
```

- 默认满 25 条或等满 10 分钟提取。每批按原顺序取同一个群的消息，失败时保留待重试。
- 提取复用 `socialV2.contextMemory` 的模型网关和凭据。Token 用量在控制台单列。
- `learnerPreset` 和 `workspaceTitle` 用于 DSH 词义研究。改动其中任一项会重建研究会话。
- `autoResearch` 默认关闭。启用后，候选计数到 `inferenceThresholds` 时可以自动进行联网研究。
