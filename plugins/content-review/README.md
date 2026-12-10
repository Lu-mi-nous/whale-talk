# 内容审查插件（content-review）

群聊的 X 单帖文本请求使用本地规则、X 敏感标记和 Google `gemini-decision-1`。审查通过后，实际审过的文本才会进入聊天模型。审核器收到的内容是明确请求对应的限长正文。

## 目录

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 插件声明：id / configPath `xMonitor.review` / 权限 / 控制台卡片 |
| `index.js` | 生命周期 + 控制台卡片（开关/模式/审计摘要） |
| `lib/review.mjs` | `reviewText` 统一入口、本地规则、审计（JSONL）、统计 |
| `config.reference.js` | 配置字段清单（可读版） |

## 审核语义

- `reviewText(text, { cfg, modelReview })` 返回 `{ decision, action, categories, reason, hash }`；
- 本地规则：`keywordsByCategory`（按分类的关键词表）+ `blockedDomains`（危险域名）；
- 模型审核由调用方注入（只读、强制 JSON）；超时/格式错误按 `failClosed` 处理；
- `mode: 'warn'` 只写审计不拦；`mode: 'block'` 命中即拒发；
- 审计写到 `xMonitor.review.auditFile`（默认 `state/x-monitor/review-audit.jsonl`），
  记录哈希、分类、固定判定原因、动作和时间。

## 敏感词表为什么不进仓库

词表本身就是敏感内容。`keywordsByCategory` / `blockedDomains` 默认空，
由使用者在自己的 `config.json` 里维护；仓库只提供机制与示例结构，不提供词表。

## 配置（`config.json` → `xMonitor.review`）

```jsonc
{
  "enabled": true,
  "mode": "block",
  "failClosed": true,
  "decisionThreshold": 0.2,
  "maxChars": 4000,
  "timeoutMs": 8000,
  "keywordsByCategory": {},
  "blockedDomains": [],
  "auditFile": "state/x-monitor/review-audit.jsonl",
  "auditMaxEntries": 2000
}
```

## 群聊 X 阅读接线

`src/x-post-read.js` 从 `socialV2.replyGate.decisionGate` 复用 Google 凭据与代理，并固定调用 Google Decisions 端点。每项风险分数都必须低于 `decisionThreshold`。群聊入口要求 `enabled=true`、`mode=block`、`failClosed=true`。请求仅授权一次，审查失败返回短状态。
