// 16 Token 用量（C5 真模块卡，逻辑自 legacy-runtime 迁入）。
import { api as defaultApi } from '../core/api.js';
import { renderTokenUsageChart, renderQoderCreditsChart } from './16-token-charts.js';
import { setupTokenCollapsiblePanels } from './16-token-panels.js';
import { createTokenDayCalendar } from './16-token-calendar.js';

export async function mount(container, ctx = {}) {
  const api = ctx.api || defaultApi;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  container.innerHTML = "      <div id=\"tokenStatus\" class=\"meta\">加载中…</div>\n      <div id=\"tokenToday\" style=\"margin-top:10px\"></div>\n      <div id=\"tokenTotal\" class=\"meta\" style=\"margin-top:6px\"></div>\n      <div id=\"tokenUsageChart\"></div>\n      <div id=\"tokenQoder\" style=\"margin-top:12px\"></div>\n      <div id=\"tokenQoderChart\"></div>\n      <!-- 按日审阅与快捷操作栏 -->\n      <div class=\"row\" style=\"margin-top:12px;align-items:center;flex-wrap:wrap;gap:8px\">\n        <label style=\"margin:0;flex:none\">按日审阅</label>\n        <div id=\"tokenDayPick\" class=\"tk-cal-host\"></div>\n        <button id=\"tokenToggleAll\" class=\"small\">全部展开</button>\n        <button id=\"tokenRefresh\" class=\"small\">重新统计</button>\n        <button id=\"tokenReport\" class=\"small\">生成报表图</button>\n        <span class=\"meta\" id=\"tokenMsg\"></span>\n      </div>\n      <div class=\"meta\" id=\"tokenDayPickHint\" style=\"margin-top:4px\"></div>\n      <div id=\"tokenReportPreview\" style=\"margin-top:10px\"></div>\n      <!-- 以下明细与工具区默认全部收起，点击右侧「展开 / 收起」按需查看，按住左侧手柄或标题栏可拖动自定义排序 -->\n      <div id=\"tokenSections\" class=\"tk-sections\">\n      <details class=\"ctx-shared tk-collapse\" data-tk-sec=\"sources\">\n        <summary><span class=\"tk-sum-left\"><span>按来源 / 插件用量</span><span class=\"meta\" id=\"tkSumSources\">加载中…</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div id=\"tokenSources\" class=\"tk-sec-body\"></div>\n      </details>\n      <details class=\"ctx-shared tk-collapse\" data-tk-sec=\"days\">\n        <summary><span class=\"tk-sum-left\"><span>按日明细</span><span class=\"meta\" id=\"tkSumDays\">加载中…</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div id=\"tokenDays\" class=\"tk-sec-body\"></div>\n      </details>\n      <details class=\"ctx-shared tk-collapse\" data-tk-sec=\"models\">\n        <summary><span class=\"tk-sum-left\"><span>按模型明细</span><span class=\"meta\" id=\"tkSumModels\">加载中…</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div id=\"tokenModels\" class=\"tk-sec-body\"></div>\n      </details>\n      <details class=\"ctx-shared tk-collapse\" data-tk-sec=\"sessions\">\n        <summary><span class=\"tk-sum-left\"><span>按会话明细</span><span class=\"meta\" id=\"tkSumSessions\">加载中…</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div id=\"tokenSessions\" class=\"tk-sec-body\"></div>\n      </details>\n      <details class=\"ctx-shared tk-collapse\" data-tk-sec=\"turnMetrics\">\n        <summary><span class=\"tk-sum-left\"><span>回合效率（T5）</span><span class=\"meta\" id=\"tkSumTurnMetrics\">加载中…</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div id=\"tokenTurnMetrics\" class=\"tk-sec-body\"></div>\n      </details>\n      <details id=\"tokenReportPanel\" class=\"ctx-shared tk-collapse\" data-tk-sec=\"reportPanel\">\n        <summary><span class=\"tk-sum-left\"><span>多视图 PNG 报表预览</span><span class=\"meta\">可切换 视图 / 口径 / 窗口</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div class=\"tk-sec-body\">\n          <iframe class=\"console-panel\" data-panel-src=\"/api/console/panel/token-report\"\n            sandbox=\"allow-scripts\" loading=\"lazy\" title=\"Token 报表预览\"\n            style=\"width:100%;height:520px;border:0;border-radius:10px\"></iframe>\n          <div class=\"meta\" style=\"margin-top:4px\">预览面板可切换 视图 / 口径 / 窗口；「生成报表图」使用默认总览。</div>\n        </div>\n      </details>\n      <details id=\"qoderCreditsPanel\" class=\"ctx-shared tk-collapse\" data-tk-sec=\"qoderConfig\">\n        <summary><span class=\"tk-sum-left\"><span>Qoder 积分同步与校准</span><span class=\"meta\" id=\"qcSummaryState\">加载中…</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div class=\"tk-sec-body\">\n          <div class=\"row\" style=\"gap:10px;flex-wrap:wrap;align-items:center\">\n            <label style=\"margin:0;flex:none\"><input type=\"checkbox\" id=\"qcEnabled\"> 启用</label>\n            <label style=\"margin:0;flex:none\">网关地址 <input type=\"text\" id=\"qcGatewayUrl\" placeholder=\"留空复用 contextMemory.gatewayUrl\" style=\"width:220px\"></label>\n            <label style=\"margin:0;flex:none\">积分/USD <input type=\"number\" id=\"qcCreditsPerUsd\" min=\"1\" step=\"1\" style=\"width:80px\"></label>\n            <label style=\"margin:0;flex:none\">校准倍率 <input type=\"number\" id=\"qcCalibrationFactor\" min=\"0.01\" step=\"0.01\" style=\"width:80px\"></label>\n          </div>\n          <div class=\"row\" style=\"margin-top:8px;gap:10px;flex-wrap:wrap;align-items:center\">\n            <label style=\"margin:0;flex:none\">面板密码（可选） <input type=\"password\" id=\"qcPanelPassword\" autocomplete=\"new-password\" placeholder=\"填写后同步官方逐日实扣\" style=\"width:200px\"></label>\n            <span class=\"meta\" id=\"qcPwdState\"></span>\n            <button id=\"qcSave\" class=\"small\">保存并同步</button>\n            <button id=\"qcRefresh\" class=\"small\">立即刷新积分</button>\n            <button id=\"qcClearPwd\" class=\"small\" style=\"display:none\">清除密码</button>\n            <span class=\"meta\" id=\"qcMsg\"></span>\n          </div>\n          <div class=\"meta\" style=\"margin-top:6px\">\n            免密拉取本地 Qoder 网关 <code>/credits/summary</code>（实时余额）与 <code>/pricing</code>、<code>/v1/models</code>（按模型参考单价折算估算积分，自动排除 Gemini 等非 Qoder 渠道）；\n            可选填写面板密码后额外读取 <code>/accounts/credits/usage</code> 官方逐日实扣用于对照与一键校准。仅在控制台展示，不向群聊报表暴露账号余额。\n          </div>\n        </div>\n      </details>\n      <!-- 会话级 Token 熔断（二期 F3）：默认关闭；开启后达到阈值的会话停止自动唤醒/B站自主刷。 -->\n      <details id=\"tokenFusePanel\" class=\"ctx-shared tk-collapse\" data-tk-sec=\"fuse\">\n        <summary><span class=\"tk-sum-left\"><span>会话级 Token 熔断</span><span class=\"meta\" id=\"tokenFuseStats\">加载中…</span></span><span class=\"tk-toggle-btn\" aria-hidden=\"true\"></span></summary>\n        <div class=\"tk-sec-body\">\n          <div class=\"row\" style=\"gap:10px;flex-wrap:wrap;align-items:center\">\n            <label style=\"margin:0;flex:none\"><input type=\"checkbox\" id=\"tokenFuseEnabled\"> 启用</label>\n            <span class=\"meta\" style=\"flex:none\">全局默认（只影响未自定义的会话）：</span>\n            <label class=\"fuse-global\" style=\"margin:0;flex:none\">提醒 <input type=\"number\" id=\"tokenFuseWarn\" min=\"0\" step=\"any\"><select id=\"tokenFuseWarnUnit\" aria-label=\"全局提醒阈值单位\"></select></label>\n            <label class=\"fuse-global\" style=\"margin:0;flex:none\">熔断 <input type=\"number\" id=\"tokenFuseFuse\" min=\"0\" step=\"any\"><select id=\"tokenFuseFuseUnit\" aria-label=\"全局熔断阈值单位\"></select></label>\n            <label class=\"fuse-global\" style=\"margin:0;flex:none\">未缓存 <input type=\"number\" id=\"tokenFuseUncached\" min=\"0\" step=\"any\"><select id=\"tokenFuseUncachedUnit\" aria-label=\"全局未缓存阈值单位\"></select></label>\n            <button id=\"tokenFuseSave\" class=\"small\">保存全局</button>\n            <span class=\"meta\" id=\"tokenFuseMsg\"></span>\n          </div>\n          <div class=\"meta\" style=\"margin-top:6px\">\n            按自然日（上海时区）累计「总输入（含缓存，含摘要器）」；熔断后只停该会话的自动唤醒和 B 站自主刷，\n            管理员私聊与控制台手动操作不受影响。下方表格可逐会话覆盖全局阈值（K/M/B 单位）。\n            「停用使用」优先于熔断。停用期间暂停该会话的自动唤醒、黑话采集、记忆抽取和 B 站自主浏览。控制台手动唤醒或总结会正常计量；手动解除熔断后下表从解除时刻重新计数。\n          </div>\n          <div id=\"tokenFuseList\" style=\"margin-top:8px\">展开后加载…</div>\n        </div>\n      </details>\n      </div>\n      <div class=\"meta\" id=\"tokenHint\" style=\"margin-top:10px\">\n        统计范围包含：主会话（DSH 转录）、插件 DSH 会话（如黑话词义研究）与插件/后台网关直连调用（黑话采集、X 帖子翻译、内容审查、唤醒预判、记忆摘要与陪伴抽取）。\n        Qoder 积分默认按网关 <code>/pricing</code> 参考单价与倍率同步折算（仅控制台可见，不含非 Qoder 渠道）。总输入 = 未缓存输入 + 缓存读（provider 的 prompt_tokens），\n        输出是 completion_tokens。\n        <b>每日更新</b>：跨天自动重算，平时每 6 小时刷新一次；也可点「重新统计」手动刷新。\n        统计已按 (turn, step, 用量) 去重——同一份 usage 在流式增量与最终汇总里各出现一次，\n        直接累加会翻倍。\n      </div>\n";

function tkAgo(ms) {
  const t = Number(ms) || 0;
  if (!t) return '从未';
  const d = Math.max(0, Date.now() - t);
  if (d < 60 * 1000) return '刚刚';
  if (d < 3600 * 1000) return `${Math.round(d / 60000)} 分钟前`;
  if (d < 24 * 3600 * 1000) return `${Math.round(d / 3600000)} 小时前`;
  return `${Math.round(d / 86400000)} 天前`;
}

function tkNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(v);
}
function tkFull(n) { return (Number(n) || 0).toLocaleString('en-US'); }
function tkCredit(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  if (Math.abs(v) >= 10000) return (v / 1000).toFixed(1) + 'K';
  if (Math.abs(v) >= 100) return Math.round(v).toLocaleString('en-US');
  return (Math.round(v * 10) / 10).toFixed(1);
}
function tkUsd(n) {
  const v = Number(n) || 0;
  return '$' + v.toFixed(2);
}

// 「按日审阅」当前选中的日期：'all' = 全时段总计，否则 YYYY-MM-DD。
// 放在模块级而不是从 <select> 现读：刷新时 select 会被重建，保留选择才不会每次跳回"总计"。
// 记住选择的理由——用户切到某天在看模型明细时，60 秒自动刷新不该把他的选择冲掉。
let TK_SELECTED_DAY = 'all';
// 16 卡「按会话」默认只看前 10 个，展开状态跨 60 秒刷新保留。
let TK_SHOW_ALL_SESSIONS = false;
let TK_CHART_DAYS = 14;
let QC_PANEL_DIRTY = false;
let dayCalendar = null;

async function refreshTokenUsage() {
  const statusEl = document.getElementById('tokenStatus');
  if (!statusEl) return;
  try {
    const q = TK_SELECTED_DAY && TK_SELECTED_DAY !== 'all'
      ? `?date=${encodeURIComponent(TK_SELECTED_DAY)}`
      : '';
    const r = await api('/api/socialV2/token-usage' + q);
    if (!r?.ok) {
      // 选中的日期在重新统计后消失了（比如跨天、或那天被清理）：退回总计并重取一次，
      // 否则用户会卡在一个永远查不到数据的选项上。
      if (r?.error && TK_SELECTED_DAY !== 'all') { TK_SELECTED_DAY = 'all'; return refreshTokenUsage(); }
      statusEl.textContent = '读取失败';
      return;
    }
    if (!r.ready) {
      statusEl.innerHTML = '<span class="pill">尚未统计</span> 桥接启动约 30 秒后会自动算一次，也可点下面的「重新统计」';
      for (const id of ['tokenUsageChart', 'tokenQoderChart', 'tokenQoder', 'tokenSources', 'tokenToday', 'tokenTotal', 'tokenTurnMetrics', 'tokenDays', 'tokenModels', 'tokenSessions', 'tokenDayPickHint']) {
        const el = document.getElementById(id); if (el) el.innerHTML = '';
      }
      return;
    }

    const t = r.todayUsage || {};
    const tot = r.total || {};
    statusEl.innerHTML = `<span class="pill g">更新于 ${esc(tkAgo(r.updatedAt))}</span>`
      + `　覆盖 ${esc(String(r.files || 0))} 个会话文件　累计 ${esc(tkFull(r.calls))} 次模型调用 / ${esc(tkFull(r.turns))} 回合`;

    // 今日四项（含主会话 + 插件 + 后台摘要）
    const cell = (label, value, sub) => `<div class="tk-metric">
        <div class="tk-v">${esc(value)}</div>
        <div class="tk-l">${esc(label)}${sub ? `　<span class="meta">${esc(sub)}</span>` : ''}</div>
      </div>`;
    const totalInput = Number(t.totalInput) || ((Number(t.input) || 0) + (Number(t.cacheRead) || 0));
    const cacheHitRate = Number.isFinite(t.cacheHitRate)
      ? t.cacheHitRate
      : (totalInput > 0 ? Math.round((Number(t.cacheRead) || 0) / totalInput * 1000) / 10 : 0);
    const todayCat = r.todayByCategory || null;
    const todaySplit = todayCat && ((Number(todayCat.other?.totalTokens) || 0) > 0 || (Number(todayCat.other?.calls) || 0) > 0)
      ? `<div class="meta" style="margin-top:6px">今日构成：主会话 <b>${esc(tkNum(todayCat.main?.totalTokens || 0))}</b>（${esc(tkFull(todayCat.main?.calls || 0))} 次）`
        + ` · 插件 <b>${esc(tkNum(todayCat.plugins?.totalTokens || 0))}</b>（${esc(tkFull(todayCat.plugins?.calls || 0))} 次）`
        + ` · 后台 <b>${esc(tkNum(todayCat.background?.totalTokens || 0))}</b>（${esc(tkFull(todayCat.background?.calls || 0))} 次）</div>`
      : '';
    document.getElementById('tokenToday').innerHTML = `
      <div class="tk-sub">今日（${esc(r.today)}，含主会话与插件）</div>
      <div class="tk-today">
        ${cell('总输入（含缓存）', tkNum(totalInput), `${tkFull(totalInput)} · 缓存命中 ${cacheHitRate}%`)}
        ${cell('其中未缓存', tkNum(t.input), tkFull(t.input))}
        ${cell('输出 tokens', tkNum(t.output), tkFull(t.output))}
        ${cell('模型调用', tkNum(t.calls), `${tkFull(t.calls)} 次`)}
      </div>
      ${todaySplit}
      <div class="meta" style="margin-top:6px">口径：总输入 = 未缓存输入 + 缓存读；缓存读是命中缓存的上下文，按每次请求累计。</div>`;

    // 累计
    const totTotalInput = Number(tot.totalInput) || ((Number(tot.input) || 0) + (Number(tot.cacheRead) || 0));
    const totHitRate = Number.isFinite(tot.cacheHitRate)
      ? tot.cacheHitRate
      : (totTotalInput > 0 ? Math.round((Number(tot.cacheRead) || 0) / totTotalInput * 1000) / 10 : 0);
    const totCat = r.totalByCategory || null;
    const totSplit = totCat && ((Number(totCat.other?.totalTokens) || 0) > 0 || (Number(totCat.other?.calls) || 0) > 0)
      ? `　（主会话 <b>${esc(tkNum(totCat.main?.totalTokens || 0))}</b> / 插件 <b>${esc(tkNum(totCat.plugins?.totalTokens || 0))}</b> / 后台 <b>${esc(tkNum(totCat.background?.totalTokens || 0))}</b>）`
      : '';
    document.getElementById('tokenTotal').innerHTML =
      `累计：总输入 <b>${esc(tkNum(totTotalInput))}</b>（未缓存 <b>${esc(tkNum(tot.input))}</b>`
      + ` / 缓存读 <b>${esc(tkNum(tot.cacheRead))}</b> / 命中率 <b>${esc(String(totHitRate))}%</b>）`
      + `　输出 <b>${esc(tkNum(tot.output))}</b>`
      + (tot.reasoning ? `　其中推理 <b>${esc(tkNum(tot.reasoning))}</b>` : '')
      + totSplit;

    // ── 顶端 Token 报表图（交互式 SVG：渐变堆叠柱 + 缓存命中率折线 + 日均参考线 + 浮层 Tooltip）──
    const allDaysArr = Array.isArray(r.days) ? r.days : [];
    const daysAsc = allDaysArr.slice(0, TK_CHART_DAYS).slice().reverse();
    const onSelectChartDay = (date) => {
      TK_SELECTED_DAY = TK_SELECTED_DAY === date ? 'all' : date;
      void refreshTokenUsage();
    };
    const onChangeChartRange = (n) => {
      TK_CHART_DAYS = n;
      void refreshTokenUsage();
    };
    renderTokenUsageChart(document.getElementById('tokenUsageChart'), {
      days: daysAsc,
      today: r.today,
      selectedDay: TK_SELECTED_DAY,
      rangeDays: TK_CHART_DAYS,
      availableDaysCount: allDaysArr.length,
      tkNum,
      tkFull,
      onSelectDay: onSelectChartDay,
      onChangeRange: onChangeChartRange
    });

    // ── Qoder 积分同步与估算（仅控制台可见）──
    const qc = r.qoderCredits || null;
    const qcOn = Boolean(qc && qc.enabled);
    const qcEl = document.getElementById('tokenQoder');
    const syncQcPanel = () => {
      const cfg = qc?.config || {};
      const stateEl = document.getElementById('qcSummaryState');
      if (stateEl) {
        stateEl.textContent = !qc ? '未接入'
          : !qc.enabled ? '已关闭'
          : qc.connected
            ? `已连接 · ${qc.officialConnected ? '含官方逐日对照' : '免密估算模式'} · ${tkAgo(qc.fetchedAt)}`
            : `网关未连（内置单价兜底）`;
      }
      if (!QC_PANEL_DIRTY && qc?.config) {
        const elEn = document.getElementById('qcEnabled');
        const elUrl = document.getElementById('qcGatewayUrl');
        const elRate = document.getElementById('qcCreditsPerUsd');
        const elFac = document.getElementById('qcCalibrationFactor');
        if (elEn) elEn.checked = cfg.enabled !== false;
        if (elUrl) elUrl.value = cfg.gatewayUrl || '';
        if (elRate) elRate.value = String(cfg.creditsPerUsd ?? 100);
        if (elFac) elFac.value = String(cfg.calibrationFactor ?? 1);
      }
      const pwdState = document.getElementById('qcPwdState');
      const clearBtn = document.getElementById('qcClearPwd');
      if (pwdState) {
        pwdState.textContent = cfg.hasPanelPassword
          ? (qc?.officialError ? `已配密码（同步失败：${qc.officialError}）` : '已配置面板密码')
          : '未配置密码（仅用免密接口）';
      }
      if (clearBtn) clearBtn.style.display = cfg.hasPanelPassword ? '' : 'none';
    };
    syncQcPanel();

    if (qcEl) {
      if (!qcOn) {
        qcEl.innerHTML = '';
      } else {
        const sum = qc.summary || null;
        const accounts = Array.isArray(sum?.accounts) ? sum.accounts : [];
        const fmtExpire = (rawTs) => {
          const n = Number(rawTs) || 0;
          if (!n) return '';
          const ms = n < 1e12 ? n * 1000 : n;
          try {
            return new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
          } catch {
            return '';
          }
        };
        const realmText = sum?.byRealm && typeof sum.byRealm === 'object'
          ? Object.entries(sum.byRealm).filter(([, v]) => Number.isFinite(Number(v))).map(([k, v]) => `${k} ${tkCredit(v)}`).join(' · ')
          : '';
        const remainVal = sum
          ? `${tkCredit(sum.remain)} 积分${sum.unlimitedOrgs > 0 ? ' +' : ''}`
          : '—';
        let remainSub = '';
        if (!sum) {
          remainSub = qc.lastError || '网关未连接';
        } else if (!accounts.length) {
          remainSub = '账号池暂无已登记账号';
        } else {
          const cnt = Math.max(accounts.length, Number(sum.accountsCount) || 0);
          const parts = [`共 ${cnt} 个账号`];
          if (realmText) parts.push(realmText);
          if (sum.sharedDeduped && cnt > 1) parts.push('共享池已去重');
          remainSub = parts.join(' · ');
        }

        const accountsHtml = accounts.length
          ? `<div class="tk-qc-accounts">${accounts.map((acc) => {
            const label = acc.nickname || (acc.uid ? acc.uid.slice(0, 12) : '未命名账号');
            const realm = acc.realm || 'cn';
            const rem = Number(acc.remain) || 0;
            const unlimited = Boolean(acc.sharedUnlimited);
            const active = unlimited || rem > 0;
            const rawComp = Array.isArray(acc.composition) ? acc.composition : [];
            const visibleBuckets = rawComp.filter((b) =>
              b && ((Number(b.size) || 0) > 0 || (Number(b.remain) || 0) > 0 || (Number(b.used) || 0) > 0)
            );
            const bucketsHtml = visibleBuckets.length
              ? visibleBuckets.map((b) => {
                const bRem = Number(b.remain) || 0;
                const bSize = Number(b.size) || 0;
                const pct = bSize > 0 ? Math.max(0, Math.min(100, Math.round((bRem / bSize) * 100))) : (bRem > 0 ? 100 : 0);
                return `<div class="tk-qc-bucket">
                  <div class="tk-qc-bucket-row">
                    <span>${esc(b.name || b.kind || '额度')}</span>
                    <b>${esc(tkCredit(bRem))}${bSize > 0 ? ` / ${esc(tkCredit(bSize))}` : ''}</b>
                  </div>
                  <div class="tk-qc-bbar"><i style="width:${pct}%"></i></div>
                </div>`;
              }).join('')
              : `<div class="tk-qc-bucket">
                  <div class="tk-qc-bucket-row">
                    <span>可用额度</span>
                    <b>${esc(tkCredit(rem))}${Number(acc.size) > 0 ? ` / ${esc(tkCredit(acc.size))}` : ''}</b>
                  </div>
                </div>`;
            const exp = fmtExpire(acc.expiresAt);
            const footParts = [];
            if (exp) footParts.push(`到期 ${exp}`);
            if (Number(acc.used) > 0) footParts.push(`套餐已用 ${tkCredit(acc.used)}`);
            const footHtml = footParts.length ? `<div class="tk-qc-acc-foot">${esc(footParts.join(' · '))}</div>` : '';
            return `<div class="tk-qc-acc${active ? '' : ' depleted'}">
              <div class="tk-qc-acc-hd">
                <span class="tk-qc-acc-title">
                  <i class="tk-qc-acc-dot${active ? ' ok' : ''}"></i>
                  <b class="tk-qc-acc-name" title="${esc(acc.uid || label)}">${esc(label)}</b>
                  <span class="tk-qc-acc-realm">${esc(realm)}</span>
                </span>
                <span class="tk-qc-acc-rem">${unlimited ? '无限' : `${esc(tkCredit(rem))} 积分`}</span>
              </div>
              <div class="tk-qc-acc-buckets">${bucketsHtml}</div>
              ${footHtml}
            </div>`;
          }).join('')}</div>`
          : '';

        const todayC = qc.today || {};
        const todaySub = `${tkUsd(todayC.usd)}${todayC.officialCredits != null ? ` · 官方实扣 ${tkCredit(todayC.officialCredits)}` : ''}`;
        const totalC = qc.total || {};
        const totalSub = `${tkUsd(totalC.usd)}${totalC.officialTotal != null ? ` · 官方累计 ${tkCredit(totalC.officialTotal)}` : ''}`;

        const factorText = `${qc.config?.creditsPerUsd ?? 100} 积分/USD`
          + ((Number(qc.config?.calibrationFactor) || 1) !== 1 ? ` × ${qc.config.calibrationFactor}` : '');
        const fittedRates = qc.fittedRateSummary;
        const pricingText = fittedRates ? '按网关扣分估算' : factorText;
        const pricingHint = fittedRates
          ? `${fittedRates.models} 个模型 · ${fittedRates.samples} 条计费样本 · ${fittedRates.tokenTypeModels} 个按 Token 类型拟合`
          : (qc.pricingSource === 'gateway' ? '单价来自网关 /pricing' : '单价来自内置兜底表');
        const statusPill = qc.connected
          ? `<span class="pill g">网关已同步 · ${esc(tkAgo(qc.fetchedAt))}</span>`
          : `<span class="pill">内置单价兜底</span>`;
        const sug = qc.calibrationSuggestion;
        const sugHtml = sug
          ? `<div class="meta" style="margin-top:6px">官方对照（近 ${esc(String(sug.overlapDays))} 个重叠日）：官方实扣 <b>${esc(tkCredit(sug.officialSum))}</b> vs 原始估算 <b>${esc(tkCredit(sug.estimatedRawSum))}</b>，建议校准倍率 <b>${esc(String(sug.suggestedFactor))}</b>　<button class="small" data-qc-apply-factor="${esc(String(sug.suggestedFactor))}">应用建议倍率</button></div>`
          : '';
        const errHtml = qc.officialError
          ? `<div class="meta" style="margin-top:4px;color:var(--err)">官方逐日同步异常：${esc(qc.officialError)}</div>`
          : (!qc.connected && qc.lastError ? `<div class="meta" style="margin-top:4px">网关同步提示：${esc(qc.lastError)}</div>` : '');

        qcEl.innerHTML = `
          <div class="tk-qc-hd">
            <span class="tk-sub" style="margin:0">Qoder 积分消耗与余额（${esc(qc.gatewayUrl || '内置单价')}） ${statusPill}</span>
            <button type="button" class="small" data-qc-refresh="1">刷新账号池</button>
          </div>
          <div class="tk-today">
            ${cell('账号池剩余积分', remainVal, remainSub)}
            ${cell('今日估算消耗', `${tkCredit(todayC.credits)} 积分`, todaySub)}
            ${cell('累计估算消耗', `${tkCredit(totalC.credits)} 积分`, totalSub)}
            ${cell('当前折算口径', pricingText, pricingHint)}
          </div>
          ${accountsHtml}
          ${sugHtml}${errHtml}`;
      }
    }

    // ── 顶端 Qoder 积分报表图（交互式 SVG：渐变面积趋势 + 圆角柱 / 官方双柱对照 + 浮层 Tooltip）──
    const qcChartEl = document.getElementById('tokenQoderChart');
    if (qcChartEl) {
      if (!qcOn || !daysAsc.length) {
        qcChartEl.innerHTML = '';
      } else {
        renderQoderCreditsChart(qcChartEl, {
          days: daysAsc,
          byDay: qc.byDay || {},
          today: r.today,
          selectedDay: TK_SELECTED_DAY,
          rangeDays: TK_CHART_DAYS,
          availableDaysCount: allDaysArr.length,
          officialConnected: Boolean(qc.officialConnected),
          fittedRates: Boolean(qc.fittedRateSummary),
          tkCredit,
          tkUsd,
          onSelectDay: onSelectChartDay,
          onChangeRange: onChangeChartRange
        });
      }
    }

    // T5 回合效率（2026-10-29）：与「会话 token 总量」分开看——
    // 总量受上下文窗口影响很大，tokens/回合 与有效成本才反映 T1–T4 的收益。
    const tmEl = document.getElementById('tokenTurnMetrics');
    const sumTmEl = document.getElementById('tkSumTurnMetrics');
    if (tmEl) {
      const tm = r.turnMetrics;
      const x = tm?.totals;
      if (!tm?.ok || !x || !Number(x.turns)) {
        if (sumTmEl) sumTmEl.textContent = '暂无数据';
        tmEl.innerHTML = '<div class="meta">暂无回合指标；静默摘要回合与断流回合不计入。</div>';
      } else {
        const pct = (v) => `${Math.round((Number(v) || 0) * 1000) / 10}%`;
        if (sumTmEl) {
          sumTmEl.textContent = `${tm.day || '今日'} · ${tkFull(x.turns)} 回合 · 有效 ${tkNum(x.effectiveTokensPerTurn)}/回合 · 命中 ${pct(x.cacheHitRatio)}`;
        }
        const row = (label, value, note) =>
          `<tr><td>${esc(label)}</td><td class="num">${esc(value)}</td><td class="meta">${esc(note)}</td></tr>`;
        tmEl.innerHTML = `
          <table class="tk-table">
            <thead><tr><th>指标</th><th class="num">数值</th><th>口径</th></tr></thead>
            <tbody>
              ${row('回合 / 发送消息', `${tkFull(x.turns)} / ${tkFull(x.sentMessages)}`, '完成回合 / 实际发到 QQ 的消息')}
              ${row('tokens / 回合', tkNum(x.tokensPerTurn), `总输入（含缓存）+输出；有效 ${tkNum(x.effectiveTokensPerTurn)}`)}
              ${row('tokens / 消息', tkNum(x.tokensPerSentMessage), `有效 ${tkNum(x.effectiveTokensPerSentMessage)}`)}
              ${row('模型调用 / 回合', Number(x.modelCallsPerTurn || 0).toFixed(2), '含工具步骤')}
              ${row('工具调用 / 回合', Number(x.toolCallsPerTurn || 0).toFixed(2), `工具结果 ${tkNum(x.toolResultCharsPerTurn)} 字符/回合`)}
              ${row('缓存命中率', pct(x.cacheHitRatio), `未缓存输入 ${tkNum(x.uncachedInputPerTurn)} / 回合`)}
              ${row('无发言唤醒', `${tkFull(x.wakeWithoutReply)} / ${tkFull(x.wakeTurns)}`, `无发言唤醒 tokens ${tkNum(x.wakeWithoutReplyTokens)}`)}
              ${row('空转回合', `${tkFull(x.turnsWithOnlyWait)} wait / ${tkFull(x.turnsWithOnlyMarkRead)} mark_read`, '只调 wait / 只调 mark_read 且没发言')}
              ${row('提示词字符 / 回合', tkNum(x.promptCharsPerTurn?.total), 'T3 分层后的唤醒提示总量')}
            </tbody>
          </table>
          <div class="meta" style="margin-top:6px">对比不同日期用 <code>npm run metrics:turn -- --compare 日期A,日期B</code>；这里展示所选日期的 T5 汇总。</div>`;
      }
    }

    // 按日（最近 14 天，条形对比）
    const days = Array.isArray(r.days) ? r.days.slice(0, 14) : [];
    const dayTotalInput = (d) => Number(d.totalInput) || ((Number(d.input) || 0) + (Number(d.cacheRead) || 0));
    const maxIn = Math.max(1, ...days.map(dayTotalInput));
    const sumDaysEl = document.getElementById('tkSumDays');
    if (sumDaysEl) sumDaysEl.textContent = days.length ? `最近 ${days.length} 天` : '暂无数据';
    const showQcDays = qcOn && qc?.byDay;
    const fmtDayCredit = (date) => {
      const x = qc?.byDay?.[date];
      if (!x) return '—';
      const est = tkCredit(x.credits);
      return x.officialCredits != null ? `${est} / 官 ${tkCredit(x.officialCredits)}` : est;
    };
    document.getElementById('tokenDays').innerHTML = days.length ? `
      <table class="tk-table">
        <thead><tr><th>日期</th><th></th><th class="num">总输入</th><th class="num">未缓存</th><th class="num">缓存读</th><th class="num">输出</th><th class="num">调用</th>${showQcDays ? `<th class="num">${qc.officialConnected ? '积分(估/官)' : '估算积分'}</th>` : ''}</tr></thead>
        <tbody>${days.map((d) => {
          const w = Math.round((dayTotalInput(d) / maxIn) * 90);
          const qCell = showQcDays
            ? `<td class="num" title="${esc(tkUsd(qc.byDay?.[d.date]?.usd || 0))}">${esc(fmtDayCredit(d.date))}</td>`
            : '';
          return `<tr>
            <td>${esc(d.date)}</td>
            <td><span class="tk-bar" style="width:${w}px"></span></td>
            <td class="num">${esc(tkNum(dayTotalInput(d)))}</td>
            <td class="num">${esc(tkNum(d.input))}</td>
            <td class="num">${esc(tkNum(d.cacheRead))}</td>
            <td class="num">${esc(tkNum(d.output))}</td>
            <td class="num">${esc(tkFull(d.calls))}</td>
            ${qCell}
          </tr>`;
        }).join('')}</tbody>
      </table>` : '<div class="meta">暂无按日统计数据。</div>';

    // ── 按日审阅下拉（默认「总计」）──
    // 日历选择器使用**全部有记录日期**（优先 API 的 availableDays，兼容回退 r.days），
    // 无记录的日期置灰不可点击；支持翻阅更早的历史月份。
    const pickEl = document.getElementById('tokenDayPick');
    if (pickEl) {
      const allDays = Array.isArray(r.days) ? r.days : [];
      const availDays = Array.isArray(r.availableDays) && r.availableDays.length
        ? r.availableDays
        : allDays.map((d) => d.date);
      const wanted = TK_SELECTED_DAY;
      // 选中的那天若已不在列表里（跨天/清理），退回总计
      const stillThere = wanted === 'all' || availDays.includes(wanted);
      if (!stillThere) TK_SELECTED_DAY = 'all';
      if (!dayCalendar) {
        dayCalendar = createTokenDayCalendar(pickEl, {
          onSelect: (picked) => {
            TK_SELECTED_DAY = picked || 'all';
            void refreshTokenUsage();
          }
        });
      }
      dayCalendar.update({
        value: TK_SELECTED_DAY,
        today: r.today,
        availableDays: availDays,
        days: allDays,
        tkNum
      });
    }
    // 当前口径提示：让"按模型"这块的数字属于哪一天一目了然
    const hintEl = document.getElementById('tokenDayPickHint');
    if (hintEl) {
      if (r.modelScope && r.modelScope !== 'all') {
        const dayRow = (Array.isArray(r.days) ? r.days : []).find((d) => d.date === r.modelScope) || r.modelScopeUsage || {};
        const d = dayRow || {};
        hintEl.innerHTML = `按模型显示 <b>${esc(r.modelScope)}</b> 当天：`
          + `总输入 ${esc(tkNum(dayTotalInput(d)))}（未缓存 ${esc(tkNum(d.input || 0))} / 缓存读 ${esc(tkNum(d.cacheRead || 0))}）`
          + ` / 输出 ${esc(tkNum(d.output || 0))} / 调用 ${esc(tkFull(d.calls || 0))} 次`;
      } else {
        // 注意措辞：这里所有模型合计是**全部天**的累计（API 最多给 30 天），
        // 而上面的表格只显示最近 14 天。写成"14 天合起来"会让人把两个口径搞混
        // （实测 全时段=42,139 次 vs 最近 14 天=23,754 次，差了近一倍）。
        hintEl.textContent = '按模型显示全时段累计（所有已统计的天）';
      }
    }

    // ── 按来源 / 插件用量（随所选日期变化）──
    const srcEl = document.getElementById('tokenSources');
    const sumSrcEl = document.getElementById('tkSumSources');
    if (srcEl) {
      const src = r.sources || null;
      if (!src) {
        if (sumSrcEl) sumSrcEl.textContent = '未返回';
        srcEl.innerHTML = '<div class="meta">当前桥接进程尚未返回来源明细，请先在控制台重启桥接并刷新页面。</div>';
      } else {
        const srcScope = src.scopeDay && src.scopeDay !== 'all' ? src.scopeDay : '全时段';
        const isAllScope = !src.scopeDay || src.scopeDay === 'all';
        const activeItems = Array.isArray(src.items)
          ? src.items.filter((x) => (Number(x.totalTokens) || 0) > 0 || (Number(x.calls) || 0) > 0
            || (Number(x.gatewayFailures) || 0) > 0 || (Number(x.invalidOutputs) || 0) > 0)
          : [];
        const trackedDefaults = [
          { id: 'slang-research', label: '黑话词义研究', category: 'plugin', kind: 'dsh' },
          { id: 'slang-extract', label: '黑话采集', category: 'plugin', kind: 'gateway' },
          { id: 'x-posts', label: 'X 帖子翻译', category: 'plugin', kind: 'gateway' },
          { id: 'content-review', label: '内容审查', category: 'plugin', kind: 'gateway' },
          { id: 'decision-gate', label: '唤醒预判（Decisions）', category: 'background', kind: 'gateway' },
          { id: 'episode', label: '情节摘要（记忆）', category: 'background', kind: 'gateway' },
          { id: 'companion', label: '陪伴记忆抽取', category: 'background', kind: 'gateway' }
        ];
        const items = activeItems.slice();
        if (isAllScope) {
          const present = new Set(items.map((x) => x.id));
          for (const def of trackedDefaults) {
            if (!present.has(def.id)) {
              items.push({ ...def, input: 0, cacheRead: 0, output: 0, totalInput: 0, totalTokens: 0, calls: 0, share: 0 });
            }
          }
        }
        const catMeta = {
          main: { label: '主会话', pill: 'g' },
          plugin: { label: '插件', pill: 'b' },
          background: { label: '后台', pill: '' }
        };
        const otherTok = Number(src.other?.totalTokens) || 0;
        const allTok = Number(src.total?.totalTokens) || 0;
        const otherShare = allTok > 0 ? Math.round((otherTok / allTok) * 1000) / 10 : 0;
        if (sumSrcEl) {
          sumSrcEl.textContent = `${srcScope} · ${activeItems.length} 项活跃`
            + (allTok > 0 ? ` · 合计 ${tkNum(allTok)}` : '');
        }
        const srcHead = src.total
          ? `<div class="meta" style="margin-bottom:6px">合计 总输入 ${esc(tkNum(src.total.totalInput))}`
            + ` / 输出 ${esc(tkNum(src.total.output))} / 调用 ${esc(tkFull(src.total.calls))} 次`
            + (otherTok > 0 || (Number(src.other?.calls) || 0) > 0
              ? ` · 插件与后台合计 <b>${esc(tkNum(otherTok))}</b>（占比 ${esc(String(otherShare))}%，插件 ${esc(tkNum(src.plugins?.totalTokens || 0))} / 后台 ${esc(tkNum(src.background?.totalTokens || 0))}）`
              : '')
            + '</div>'
          : '';
        const diagNote = (x) => {
          const notes = [];
          if (x.kind === 'dsh' && Number(x.files) > 0) notes.push(`${x.files} 文件`);
          if (Number(x.gatewayFailures) > 0) notes.push(`失败 ${x.gatewayFailures}`);
          if (Number(x.invalidOutputs) > 0) notes.push(`解析异常 ${x.invalidOutputs}`);
          return notes.length ? ` <span class="meta">（${esc(notes.join(' · '))}）</span>` : '';
        };
        const showQcSrc = qcOn && qc?.bySource;
        srcEl.innerHTML = items.length ? `
          ${srcHead}
          <table class="tk-table">
            <thead><tr><th>来源</th><th>分类</th><th class="num">总输入</th><th class="num">未缓存</th><th class="num">缓存读</th><th class="num">输出</th><th class="num">调用</th><th class="num">占比</th>${showQcSrc ? '<th class="num">估算积分</th>' : ''}</tr></thead>
            <tbody>${items.map((x) => {
              const cm = catMeta[x.category] || { label: x.category || '其它', pill: '' };
              const pillCls = cm.pill ? `pill ${cm.pill}` : 'pill';
              const qs = showQcSrc ? qc.bySource?.[x.id] : null;
              const qCell = showQcSrc
                ? `<td class="num" title="${esc(qs?.priced ? tkUsd(qs.usd) : (qs?.note || '非 Qoder 渠道'))}">${esc(qs?.priced ? tkCredit(qs.credits) : '—')}</td>`
                : '';
              return `<tr>
                <td title="${esc(x.id || '')}">${esc(x.label || x.id || '')}${diagNote(x)}</td>
                <td><span class="${pillCls}">${esc(cm.label)}</span></td>
                <td class="num">${esc(tkNum(x.totalInput))}</td>
                <td class="num">${esc(tkNum(x.input))}</td>
                <td class="num">${esc(tkNum(x.cacheRead))}</td>
                <td class="num">${esc(tkNum(x.output))}</td>
                <td class="num">${esc(tkFull(x.calls))}</td>
                <td class="num">${esc(String(x.share ?? 0))}%</td>
                ${qCell}
              </tr>`;
            }).join('')}</tbody>
          </table>
          <div class="meta" style="margin-top:4px">已接入统计：主会话、黑话词义研究（DSH）、黑话采集（网关）、X 帖子翻译、内容审查、唤醒预判（Decisions）、记忆摘要与陪伴抽取。</div>` : `
          <div class="meta">这一天没有任何主会话或插件的模型调用记录。</div>`;
      }
    }

    // ── 按模型（随所选日期变化）──
    const models = Array.isArray(r.models) ? r.models : [];
    const scopeLabel = r.modelScope && r.modelScope !== 'all' ? r.modelScope : '全时段';
    const sumModelsEl = document.getElementById('tkSumModels');
    if (sumModelsEl) sumModelsEl.textContent = `${scopeLabel} · ${models.length} 个模型`;
    const scopeUsage = r.modelScopeUsage || null;
    const modelHead = scopeUsage
      ? `<div class="meta" style="margin-bottom:6px">合计 总输入 ${esc(tkNum(scopeUsage.totalInput || scopeUsage.input + scopeUsage.cacheRead))}`
        + `（未缓存 ${esc(tkNum(scopeUsage.input))} / 缓存读 ${esc(tkNum(scopeUsage.cacheRead))}）`
        + ` / 输出 ${esc(tkNum(scopeUsage.output))}`
        + ` / 调用 ${esc(tkFull(scopeUsage.calls))} 次</div>`
      : '';
    const showQcModels = qcOn && qc?.byModel;
    document.getElementById('tokenModels').innerHTML = models.length ? `
      ${modelHead}
      <table class="tk-table">
        <thead><tr><th>模型</th><th class="num">总输入</th><th class="num">未缓存</th><th class="num">缓存读</th><th class="num">输出</th><th class="num">调用</th>${showQcModels ? '<th class="num">估算积分</th>' : ''}</tr></thead>
        <tbody>${models.map((m) => {
          const qm = showQcModels ? qc.byModel?.[m.model] : null;
          const qCell = showQcModels
            ? `<td class="num" title="${esc(qm?.priced ? `${tkUsd(qm.usd)} (${qm.upstreamKey})` : '非 Qoder 模型')}">${esc(qm?.priced ? tkCredit(qm.credits) : '—')}</td>`
            : '';
          return `<tr>
            <td>${esc(m.model)}</td>
            <td class="num">${esc(tkNum(m.totalInput || (Number(m.input) || 0) + (Number(m.cacheRead) || 0)))}</td>
            <td class="num">${esc(tkNum(m.input))}</td>
            <td class="num">${esc(tkNum(m.cacheRead))}</td>
            <td class="num">${esc(tkNum(m.output))}</td>
            <td class="num">${esc(tkFull(m.calls))}</td>
            ${qCell}
          </tr>`;
        }).join('')}</tbody>
      </table>` : `
      <div class="meta">这一天没有任何模型调用记录。</div>`;

    // ── 按会话（当前 / 累计两个口径）──
    // 当前 = 映射里的当前 DSH 会话；累计 = 该 QQ 会话名下所有历史 sessionId
    // + 情节摘要器。轮换后旧会话的消耗在累计里继续存在。
    const sessEl = document.getElementById('tokenSessions');
    const sumSessEl = document.getElementById('tkSumSessions');
    // 按日审阅对按会话表生效：选某天时只显示那天的数字（当天无消耗的会话不占行）。
    const sessionScope = String(r.sessionScope || 'all');
    const isDayScope = sessionScope !== 'all';
    const allSess = (Array.isArray(r.sessions) ? r.sessions : []).filter((s) =>
      !isDayScope || (Number(s.cumulative?.totalInput) || 0) > 0 || (Number(s.summarizer?.calls) || 0) > 0);
    const unowned = (Array.isArray(r.unownedSessions) ? r.unownedSessions : []).filter((s) =>
      !isDayScope || (Number(s.totalInput) || 0) > 0);
    if (sumSessEl) sumSessEl.textContent = `${isDayScope ? sessionScope : '全时段'} · ${allSess.length} 个会话`;
    if (sessEl) {
      if (!allSess.length && !unowned.length) {
        sessEl.innerHTML = `<div class="meta">${isDayScope ? '这一天没有会话级调用记录。' : '暂无会话级数据（点「重新统计」生成）'}</div>`;
      } else {
        const shown = TK_SHOW_ALL_SESSIONS ? allSess : allSess.slice(0, 10);
        const summText = (s) => (Number(s?.calls) > 0)
          ? `${tkNum((Number(s.input) || 0) + (Number(s.cacheRead) || 0) + (Number(s.output) || 0))} / ${tkFull(s.calls)} 次`
          : '—';
        const currentHead = isDayScope ? '当前会话当日' : '当前会话总输入';
        const cumulativeHead = isDayScope ? '累计当日' : '累计总输入';
        const showQcSess = qcOn && qc?.bySession;
        const sessTable = (list, withCurrent) => `<table class="tk-table">
          <thead><tr><th>会话</th><th class="num">${currentHead}</th><th class="num">${cumulativeHead}</th><th class="num">未缓存</th><th class="num">缓存读</th><th class="num">输出</th><th class="num">调用</th><th class="num">摘要器</th>${showQcSess ? '<th class="num">估算积分</th>' : ''}</tr></thead>
          <tbody>${list.map((s) => {
            const qs = showQcSess ? qc.bySession?.[s.key] : null;
            const qCell = showQcSess
              ? `<td class="num" title="${esc(qs ? tkUsd(qs.usd) : '')}">${esc(qs ? tkCredit(qs.credits) : '—')}</td>`
              : '';
            return `<tr>
              <td title="${esc(s.key || '')}">${esc(s.displayName || s.key || '')}${Number(s.sessionCount) > 1 ? ` <span class="meta">（${Number(s.sessionCount)} 个会话）</span>` : ''}</td>
              <td class="num">${withCurrent && s.currentSessionId ? esc(tkNum(s.current?.totalInput || 0)) : '—'}</td>
              <td class="num">${esc(tkNum(s.cumulative?.totalInput || 0))}</td>
              <td class="num">${esc(tkNum(s.cumulative?.input || 0))}</td>
              <td class="num">${esc(tkNum(s.cumulative?.cacheRead || 0))}</td>
              <td class="num">${esc(tkNum(s.cumulative?.output || 0))}</td>
              <td class="num">${esc(tkFull(s.cumulative?.calls || 0))}</td>
              <td class="num">${esc(summText(s.summarizer))}</td>
              ${qCell}
            </tr>`;
          }).join('')}</tbody></table>`;
        const more = allSess.length > 10
          ? `<button id="tokenSessionToggle" class="small" style="margin-top:6px">${TK_SHOW_ALL_SESSIONS ? '收起' : `展开全部（${allSess.length}）`}</button>`
          : '';
        const unTotal = unowned.reduce((a, s) => a + (Number(s.totalInput) || 0), 0);
        const unBlock = unowned.length ? `<details style="margin-top:8px">
          <summary class="meta">内部 / 历史无主会话 ${unowned.length} 个，合计 ${esc(tkNum(unTotal))}${isDayScope ? `（${esc(sessionScope)}）` : ''}（无 QQ 归属，多为黑话学习或已删除会话）</summary>
          <table class="tk-table" style="margin-top:6px">
            <thead><tr><th>sessionId</th><th class="num">总输入</th><th class="num">调用</th></tr></thead>
            <tbody>${unowned.slice(0, 50).map((s) => `<tr><td><code>${esc(s.sessionId)}</code></td><td class="num">${esc(tkNum(s.totalInput))}</td><td class="num">${esc(tkFull(s.calls))}</td></tr>`).join('')}</tbody>
          </table></details>` : '';
        sessEl.innerHTML = `${allSess.length ? sessTable(shown, true) : '<div class="meta">这一天没有已归属会话的调用记录</div>'}${more}${unBlock}`;
        document.getElementById('tokenSessionToggle')?.addEventListener('click', () => {
          TK_SHOW_ALL_SESSIONS = !TK_SHOW_ALL_SESSIONS;
          void refreshTokenUsage();
        });
      }
    }
  } catch (e) {
    statusEl.textContent = '读取失败：' + (e?.message || e);
  }
}

// ── 会话级 Token 熔断（二期 F3）──
let TOKEN_FUSE_LOADED = false;
function splitTokenUnit(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1e9) return { value: Math.round((v / 1e9) * 100) / 100, unit: '1e9' };
  if (v >= 1e6) return { value: Math.round((v / 1e6) * 100) / 100, unit: '1e6' };
  return { value: Math.round((v / 1e3) * 100) / 100, unit: '1e3' };
}
function tokenUnitOptions(selected) {
  return [['1e3', 'K'], ['1e6', 'M'], ['1e9', 'B']]
    .map(([v, label]) => `<option value="${v}"${String(selected) === v ? ' selected' : ''}>${label}</option>`).join('');
}
function setGlobalThreshold(inputId, unitId, value) {
  const p = splitTokenUnit(value);
  const input = document.getElementById(inputId);
  const unit = document.getElementById(unitId);
  if (input) input.value = p.value;
  if (unit) unit.innerHTML = tokenUnitOptions(p.unit);
}
function tokenThresholdCell(kind, key, name, value) {
  const p = splitTokenUnit(value);
  const attr = `data-fuse-${kind}`;
  return `<td class="num"><span class="fuse-threshold"><input type="number" min="0" step="any" ${attr}="${esc(key)}" value="${p.value}" aria-label="${esc(name)} ${kind} 阈值"><select ${attr}-unit="${esc(key)}" aria-label="${esc(name)} ${kind} 单位">${tokenUnitOptions(p.unit)}</select></span></td>`;
}
function renderTokenFuseRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return '<div class="meta">暂无会话（启用后才会开始累计）。</div>';
  return `<table class="tk-table">
    <thead><tr><th>会话</th><th class="num">今日总输入</th><th class="num">未缓存</th><th class="num">调用</th><th>状态</th><th class="num">提醒阈值</th><th class="num">熔断阈值</th><th class="num">未缓存阈值</th><th>操作</th></tr></thead>
    <tbody>${list.map((x) => {
      // 手动停用优先级高于熔断：停用状态单独显示。
      const stateText = x.usageDisabled ? '已停用' : x.state === 'fused' ? '已熔断' : x.state === 'warn' ? '提醒' : '正常';
      const pill = x.usageDisabled || x.state === 'fused' ? 'r' : x.state === 'warn' ? 'b' : 'g';
      const name = x.displayName || x.key;
      const overrideTag = x.overridden ? '<span class="pill b" style="margin-left:6px">自定义</span>' : '';
      return `<tr>
        <td title="${esc(x.key)}"><b>${esc(name)}</b>${overrideTag}<div class="meta">${esc(x.key)}</div></td>
        <td class="num">${esc(tkNum(x.totalInput))}</td>
        <td class="num">${esc(tkNum(x.uncached))}</td>
        <td class="num">${esc(tkFull(x.calls))}</td>
        <td><span class="pill ${pill}">${esc(stateText)}</span></td>
        ${tokenThresholdCell('warn', x.key, name, x.warnTokens)}
        ${tokenThresholdCell('fuse', x.key, name, x.fuseTokens)}
        ${tokenThresholdCell('uncached', x.key, name, x.fuseUncachedTokens)}
        <td><span class="ctx-actions"><button class="small" data-token-fuse-save="${esc(x.key)}">保存</button>${x.overridden ? `<button class="small" data-token-fuse-clear="${esc(x.key)}" title="清除该会话自定义，改用全局默认">用全局</button>` : ''}<button class="small${x.usageDisabled ? '' : ' danger'}" data-token-usage-key="${esc(x.key)}" data-token-usage-disabled="${x.usageDisabled ? '0' : '1'}" title="手动停用后，该群自动唤醒与 B 站自主刷全部停止（优先级高于 Token 熔断）；控制台手动操作仍可放行">${x.usageDisabled ? '恢复使用' : '停用使用'}</button>${x.state === 'fused' ? `<button class="small" data-token-fuse-reset="${esc(x.key)}">解除熔断</button>` : ''}</span></td>
      </tr>`;
    }).join('')}</tbody></table>`;
}
function snapshotTokenFuseInputs() {
  const out = {};
  document.querySelectorAll('#tokenFuseList tbody tr').forEach((tr) => {
    if (tr.dataset.fuseDirty !== '1') return;
    const key = tr.querySelector('[data-token-fuse-save]')?.getAttribute('data-token-fuse-save');
    if (!key) return;
    out[key] = {
      warn: tr.querySelector('[data-fuse-warn]')?.value,
      warnUnit: tr.querySelector('[data-fuse-warn-unit]')?.value,
      fuse: tr.querySelector('[data-fuse-fuse]')?.value,
      fuseUnit: tr.querySelector('[data-fuse-fuse-unit]')?.value,
      uncached: tr.querySelector('[data-fuse-uncached]')?.value,
      uncachedUnit: tr.querySelector('[data-fuse-uncached-unit]')?.value
    };
  });
  return out;
}
function restoreTokenFuseInputs(snapshot, skipKey = '') {
  for (const [key, v] of Object.entries(snapshot || {})) {
    if (key === skipKey) continue;
    const set = (sel, value) => { const el = document.querySelector(sel); if (el && value != null) el.value = value; };
    set(`[data-fuse-warn="${key}"]`, v.warn);
    set(`[data-fuse-warn-unit="${key}"]`, v.warnUnit);
    set(`[data-fuse-fuse="${key}"]`, v.fuse);
    set(`[data-fuse-fuse-unit="${key}"]`, v.fuseUnit);
    set(`[data-fuse-uncached="${key}"]`, v.uncached);
    set(`[data-fuse-uncached-unit="${key}"]`, v.uncachedUnit);
  }
}
async function loadTokenFusePanel(force = false, opts = {}) {
  if (TOKEN_FUSE_LOADED && !force) return;
  const listEl = document.getElementById('tokenFuseList');
  const msg = document.getElementById('tokenFuseMsg');
  if (!listEl) return;
  // 保存/解除只重载该行时，不能把其它行尚未保存的编辑冲掉。
  const snapshot = opts.preserveEdits === false ? null : snapshotTokenFuseInputs();
  if (msg) msg.textContent = '加载中…';
  try {
    const r = await api('/api/socialV2/token-fuse');
    if (!r?.ok) throw new Error(r?.error || '读取失败');
    const c = r.config || {};
    document.getElementById('tokenFuseEnabled').checked = c.enabled === true;
    setGlobalThreshold('tokenFuseWarn', 'tokenFuseWarnUnit', c.warnTokens);
    setGlobalThreshold('tokenFuseFuse', 'tokenFuseFuseUnit', c.fuseTokens);
    setGlobalThreshold('tokenFuseUncached', 'tokenFuseUncachedUnit', c.fuseUncachedTokens);
    const stats = document.getElementById('tokenFuseStats');
    if (stats) stats.textContent = `${c.enabled ? '已启用' : '已关闭'} · ${r.day || '—'} · 熔断 ${Number(r.fused) || 0} / 提醒 ${Number(r.warn) || 0}`;
    listEl.innerHTML = renderTokenFuseRows(r.keys);
    if (snapshot) restoreTokenFuseInputs(snapshot, opts.skipKey || '');
    TOKEN_FUSE_LOADED = true;
    if (msg) msg.textContent = '';
  } catch (error) {
    listEl.innerHTML = `<div class="meta" style="color:var(--err)">读取失败：${esc(error?.message ?? error)}</div>`;
    if (msg) msg.textContent = '';
  }
}
async function saveTokenFuseConfig() {
  const msg = document.getElementById('tokenFuseMsg');
  if (msg) msg.textContent = '保存中…';
  try {
    const readGlobal = (id, unitId) => {
      const value = Number(document.getElementById(id)?.value) || 0;
      const unit = Number(document.getElementById(unitId)?.value) || 1e3;
      return Math.round(value * unit);
    };
    const r = await api('/api/socialV2/token-fuse-config', 'POST', {
      enabled: document.getElementById('tokenFuseEnabled').checked,
      warnTokens: readGlobal('tokenFuseWarn', 'tokenFuseWarnUnit'),
      fuseTokens: readGlobal('tokenFuseFuse', 'tokenFuseFuseUnit'),
      fuseUncachedTokens: readGlobal('tokenFuseUncached', 'tokenFuseUncachedUnit')
    });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    if (msg) msg.textContent = '全局设置已保存';
    TOKEN_FUSE_LOADED = false;
    await loadTokenFusePanel(true);
  } catch (error) {
    if (msg) msg.textContent = `保存失败：${error?.message ?? error}`;
  }
}
document.getElementById('tokenFusePanel')?.addEventListener('toggle', (e) => {
  if (e.target.open) void loadTokenFusePanel();
});
document.getElementById('tokenFuseSave')?.addEventListener('click', () => void saveTokenFuseConfig());
// 标记正在编辑的行：保存别的行/全局设置时，只恢复这些未保存的编辑，不冲掉新全局默认。
document.getElementById('tokenFuseList')?.addEventListener('input', (e) => {
  const tr = e.target.closest?.('tr');
  if (tr) tr.dataset.fuseDirty = '1';
});
document.getElementById('tokenFuseList')?.addEventListener('click', async (e) => {
  const msg = document.getElementById('tokenFuseMsg');
  const saveBtn = e.target.closest?.('[data-token-fuse-save]');
  const clearBtn = e.target.closest?.('[data-token-fuse-clear]');
  const resetBtn = e.target.closest?.('[data-token-fuse-reset]');
  const usageBtn = e.target.closest?.('[data-token-usage-key]');
  const key = saveBtn?.getAttribute('data-token-fuse-save')
    || clearBtn?.getAttribute('data-token-fuse-clear')
    || resetBtn?.getAttribute('data-token-fuse-reset')
    || usageBtn?.getAttribute('data-token-usage-key');
  if (!key) return;
  if (usageBtn) {
    const disabled = usageBtn.getAttribute('data-token-usage-disabled') === '1';
    if (disabled && !confirm(`停用 ${key} 的群聊使用？停用期间暂停自动唤醒、黑话采集、记忆抽取和 B 站自主浏览。`)) return;
    const r = await api('/api/socialV2/usage-disabled', 'POST', { key, disabled });
    if (!r?.ok) throw new Error(r?.error || '操作失败');
    if (msg) msg.textContent = disabled ? '已停用该群使用' : '已恢复该群使用';
    await loadTokenFusePanel(true, { preserveEdits: false });
    return;
  }
  try {
    if (saveBtn) {
      const read = (kind) => {
        const value = Number(document.querySelector(`[data-fuse-${kind}="${key}"]`)?.value) || 0;
        const unit = Number(document.querySelector(`[data-fuse-${kind}-unit="${key}"]`)?.value) || 1;
        return Math.round(value * unit);
      };
      const r = await api('/api/socialV2/token-fuse-override', 'POST', {
        key, warnTokens: read('warn'), fuseTokens: read('fuse'), fuseUncachedTokens: read('uncached')
      });
      if (!r?.ok) throw new Error(r?.error || '保存失败');
      if (msg) msg.textContent = '已保存该会话阈值';
    } else if (clearBtn) {
      const r = await api('/api/socialV2/token-fuse-override', 'POST', { key, clear: true });
      if (!r?.ok) throw new Error(r?.error || '恢复失败');
      if (msg) msg.textContent = '已改用全局默认';
    } else if (resetBtn) {
      if (!confirm(`解除 ${key} 的 Token 熔断？当日计数会归零。`)) return;
      const r = await api('/api/socialV2/token-fuse-reset', 'POST', { key });
      if (!r?.ok) throw new Error(r?.error || '解除失败');
      if (msg) msg.textContent = '已解除';
    }
    TOKEN_FUSE_LOADED = false;
    // 只让被操作的那一行回读服务端；其它行保留用户尚未保存的编辑。
    await loadTokenFusePanel(true, { skipKey: key });
  } catch (error) { if (msg) msg.textContent = `操作失败：${error?.message ?? error}`; }
});

document.getElementById('tokenRefresh')?.addEventListener('click', async () => {
  const msg = document.getElementById('tokenMsg');
  const btn = document.getElementById('tokenRefresh');
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = '已在后台统计（全量扫描约 15 秒）…';
  try {
    await api('/api/socialV2/token-usage-refresh', 'POST', {});
    // 轮询等结果：updatedAt 变了就算完成
    const before = (await api('/api/socialV2/token-usage'))?.updatedAt || 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      const now = await api('/api/socialV2/token-usage');
      if (now?.updatedAt && now.updatedAt !== before) {
        if (msg) msg.textContent = '统计完成';
        break;
      }
      if (i === 39 && msg) msg.textContent = '还在统计，稍后自动刷新';
    }
    await refreshTokenUsage();
  } catch (e) {
    if (msg) msg.textContent = '触发失败：' + (e?.message || e);
  } finally {
    if (btn) btn.disabled = false;
    setTimeout(() => { if (msg) msg.textContent = ''; }, 8000);
  }
});

// 生成报表图（与控制台里看到的表格同一份数据，只是画成图片版）。
// 直接 <img src> 拉同源 PNG：CSP 是 default-src 'self'，允许同源图片；
// 走 URL 而不是 fetch+blob，是因为浏览器能自己流式处理大图、也能右键另存。
document.getElementById('tokenReport')?.addEventListener('click', async () => {
  const msg = document.getElementById('tokenMsg');
  const btn = document.getElementById('tokenReport');
  const box = document.getElementById('tokenReportPreview');
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = '正在渲染（约 3 秒）…';
  try {
    const url = `/api/socialV2/token-report-image?force=1&t=${Date.now()}`;
    // 与 api() 用同一个令牌来源（localStorage['consoleToken']），但不能走 api()——
    // 那个函数总是 .json()，这里是 PNG。所以自己带一次头。
    const tk = localStorage.getItem('consoleToken');
    const res = await fetch(url, { headers: tk ? { 'x-console-token': tk } : {} });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const prev = box?.querySelector('img');
    if (prev) URL.revokeObjectURL(prev.dataset.url || '');
    const objUrl = URL.createObjectURL(blob);
    if (box) {
      box.innerHTML = `<div class="meta" style="margin-bottom:6px">报表预览（右键可另存）</div>`
        + `<img alt="Token 用量报表" style="width:100%;border:1px solid #d9e4ec;border-radius:10px">`;
      const img = box.querySelector('img');
      img.src = objUrl;
      img.dataset.url = objUrl;
    }
    if (msg) msg.textContent = `已生成（${Math.round(blob.size / 1024)}KB）`;
  } catch (e) {
    if (msg) msg.textContent = '生成失败：' + (e?.message || e);
  } finally {
    if (btn) btn.disabled = false;
    setTimeout(() => { if (msg) msg.textContent = ''; }, 8000);
  }
});

// ── 明细面板拖动自定义排序 + 优雅展开/收起动画 + 全部展开 / 全部收起 ──
let panelsCtrl = null;
const collapsePanels = () => (panelsCtrl ? panelsCtrl.getPanels() : [...container.querySelectorAll('details.tk-collapse[data-tk-sec]')]);
const isPanelOpenNow = (d) => (panelsCtrl ? panelsCtrl.isPanelEffectivelyOpen(d) : Boolean(d?.open));
const syncToggleAllBtn = () => {
  const btn = document.getElementById('tokenToggleAll');
  if (!btn) return;
  const list = collapsePanels().filter((d) => !['qoderConfig', 'fuse', 'reportPanel'].includes(d.dataset.tkSec));
  const anyOpen = list.some((d) => isPanelOpenNow(d));
  btn.textContent = anyOpen ? '全部收起' : '全部展开';
};
panelsCtrl = setupTokenCollapsiblePanels(document.getElementById('tokenSections'), {
  onSyncToggleAll: syncToggleAllBtn
});
document.getElementById('tokenToggleAll')?.addEventListener('click', () => {
  const list = collapsePanels().filter((d) => !['qoderConfig', 'fuse', 'reportPanel'].includes(d.dataset.tkSec));
  const wantOpen = !list.some((d) => isPanelOpenNow(d));
  panelsCtrl.setPanelsOpen(list, wantOpen);
  syncToggleAllBtn();
});
for (const d of collapsePanels()) {
  d.addEventListener('toggle', syncToggleAllBtn);
}
syncToggleAllBtn();

// ── Qoder 积分配置与刷新事件 ──
document.getElementById('qoderCreditsPanel')?.addEventListener('input', () => { QC_PANEL_DIRTY = true; });
document.getElementById('qoderCreditsPanel')?.addEventListener('change', () => { QC_PANEL_DIRTY = true; });

async function saveQoderCredits(extra = {}) {
  const msg = document.getElementById('qcMsg');
  if (msg) msg.textContent = '保存并同步中…';
  try {
    const payload = {
      enabled: document.getElementById('qcEnabled')?.checked !== false,
      gatewayUrl: String(document.getElementById('qcGatewayUrl')?.value || '').trim(),
      creditsPerUsd: Number(document.getElementById('qcCreditsPerUsd')?.value) || 100,
      calibrationFactor: Number(document.getElementById('qcCalibrationFactor')?.value) || 1,
      ...extra
    };
    const pwd = String(document.getElementById('qcPanelPassword')?.value || '').trim();
    if (pwd && !extra.clearPanelPassword) payload.panelPassword = pwd;
    const r = await api('/api/socialV2/qoder-credits-config', 'POST', payload);
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    const pwdInput = document.getElementById('qcPanelPassword');
    if (pwdInput) pwdInput.value = '';
    QC_PANEL_DIRTY = false;
    if (msg) {
      msg.textContent = r.officialError
        ? `已保存（官方逐日同步异常：${r.officialError}）`
        : (r.connected ? '已保存并同步网关' : `已保存（网关未连：${r.lastError || '兜底单价'}）`);
    }
    await refreshTokenUsage();
  } catch (error) {
    if (msg) msg.textContent = `保存失败：${error?.message ?? error}`;
  }
}

async function refreshQoderCreditsNow(triggerBtn = null) {
  const msg = document.getElementById('qcMsg');
  const prevText = triggerBtn?.textContent || '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '刷新中…';
  }
  if (msg) msg.textContent = '刷新中…';
  try {
    const r = await api('/api/socialV2/qoder-credits-refresh', 'POST', {});
    if (!r?.ok) throw new Error(r?.error || '刷新失败');
    if (msg) {
      msg.textContent = r.connected
        ? `已同步${r.remain != null ? `（剩余 ${tkCredit(r.remain)} 积分）` : ''}`
        : `未连上网关：${r.lastError || '请检查地址'}`;
    }
    await refreshTokenUsage();
  } catch (error) {
    if (msg) msg.textContent = `刷新失败：${error?.message ?? error}`;
  } finally {
    if (triggerBtn && triggerBtn.isConnected) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevText || '刷新账号池';
    }
  }
}

document.getElementById('qcSave')?.addEventListener('click', () => void saveQoderCredits());
document.getElementById('qcClearPwd')?.addEventListener('click', () => void saveQoderCredits({ clearPanelPassword: true }));
document.getElementById('qcRefresh')?.addEventListener('click', (e) => void refreshQoderCreditsNow(e.currentTarget));
document.getElementById('tokenQoder')?.addEventListener('click', (e) => {
  const refreshBtn = e.target.closest?.('[data-qc-refresh]');
  if (refreshBtn) {
    void refreshQoderCreditsNow(refreshBtn);
    return;
  }
  const btn = e.target.closest?.('[data-qc-apply-factor]');
  if (!btn) return;
  const f = Number(btn.getAttribute('data-qc-apply-factor'));
  if (!Number.isFinite(f) || f <= 0) return;
  const el = document.getElementById('qcCalibrationFactor');
  if (el) el.value = String(f);
  void saveQoderCredits({ calibrationFactor: f });
});

// ── 09 MCP 工具清单（只读盘点；开关在 07）────────────────────────────────

  await refreshTokenUsage();
  void loadTokenFusePanel();
}
