// 内容审查插件（R4.5-10）。
//
// 群聊按需读取 X 原帖时由桥接调用 `reviewText` 执行阻断式审查。
//
//   - 审核入口、本地规则、审计与统计都在 `lib/review.mjs`；
//   - 敏感词表**不进仓库**，由使用者写进 config.json 的 xMonitor.review。
import * as review from './lib/review.mjs';

export function create(ctx) {
  ctx.console?.registerCard?.({
    id: 'content-review',
    title: '内容审查（群聊 X 原帖）',
    description: '按本地规则和 Google 决策审核；通过的正文才会交给聊天模型。',
    endpoint: '/api/plugins/content-review/card'
  });
  ctx.console?.registerRoute?.('/api/plugins/content-review/card', (req, res, url, helpers) => {
    const cfg = ctx.config.get() || {};
    helpers.sendJson({
      ok: true,
      id: 'content-review',
      enabled: cfg.enabled === true,
      mode: cfg.mode === 'block' ? 'block' : 'warn',
      failClosed: cfg.failClosed !== false,
      audit: review.auditStats(ctx.root, cfg, { limit: 20 })
    });
  });

  function start() {
    const cfg = ctx.config.get() || {};
    if (cfg.enabled !== true) {
      ctx.log('群聊 X 内容审查已关闭，单帖读取不可用');
      return;
    }
    ctx.log(`已启用：mode=${cfg.mode === 'block' ? 'block' : 'warn'}，failClosed=${cfg.failClosed !== false}，词表分类 ${Object.keys(cfg.keywordsByCategory || {}).length} 组`);
  }

  function stop() { /* 无定时器：审计按条 append，统计按需读取 */ }

  const reviewTextWithUsage = (text, opts = {}) => review.reviewText(text, {
    onUsage: (usage, meta) => ctx.tokenUsage?.record?.(usage, meta),
    ...opts
  });

  return {
    start,
    stop,
    reviewText: reviewTextWithUsage,
    localRuleScan: review.localRuleScan,
    normalizeReviewConfig: review.normalizeReviewConfig,
    appendAudit: review.appendAudit,
    auditStats: review.auditStats
  };
}
