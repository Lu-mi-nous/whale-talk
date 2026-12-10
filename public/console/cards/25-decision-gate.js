// 18 决策模型门限（Google Gemini Decisions API 统计与动态调参）
import { api as defaultApi } from '../core/api.js';

const REASON_LABELS = {
  anyMessage: '普通群聊',
  proactiveCheck: '主动探测',
  probability: '随机概率',
  replyCheck: '回复跟进',
  poke: '戳一戳',
  keyword: '关键词',
  startupBackfill: '启动补读',
  atMention: '@提及',
  nameMention: '叫名字',
  question: '提问',
  private: '私聊'
};

function niceCeiling(rawMax, steps = 4) {
  const v = Math.max(0, Number(rawMax) || 0);
  if (v <= 0) return steps;
  const rough = v / steps;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / pow;
  const candidates = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const step = candidates.find((c) => norm <= c) || 10;
  return step * pow * steps;
}

function topRoundedBarPath(x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h));
  const x0 = x.toFixed(1);
  const x1 = (x + w).toFixed(1);
  const y0 = y.toFixed(1);
  const y1 = (y + h).toFixed(1);
  if (rad < 0.5) return `M${x0},${y1} L${x0},${y0} L${x1},${y0} L${x1},${y1} Z`;
  const rx0 = (x + rad).toFixed(1);
  const rx1 = (x + w - rad).toFixed(1);
  const yr = (y + rad).toFixed(1);
  return `M${x0},${y1} L${x0},${yr} Q${x0},${y0} ${rx0},${y0} L${rx1},${y0} Q${x1},${y0} ${x1},${yr} L${x1},${y1} Z`;
}

function buildHistogramBins(nouls, binCount, threshold) {
  const count = Math.max(4, Number(binCount) || 20);
  const step = 1 / count;
  const th = Number(threshold);
  const bins = Array.from({ length: count }, (_, i) => ({
    idx: i,
    low: i * step,
    high: (i + 1) * step,
    total: 0,
    allow: 0,
    block: 0
  }));
  let valid = 0;
  for (const raw of (nouls || [])) {
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0 || v > 1) continue;
    valid++;
    const bi = Math.min(count - 1, Math.max(0, Math.floor(v * count)));
    const b = bins[bi];
    b.total++;
    if (Number.isFinite(th) && v >= th) b.allow++;
    else b.block++;
  }
  return { bins, valid };
}

const THRESHOLD_PRESETS = [
  { label: '严格 0.48', value: 0.48 },
  { label: '保守 0.25', value: 0.25 },
  { label: '适中 0.18', value: 0.18 },
  { label: '均衡 0.12', value: 0.12 },
  { label: '宽松 0.08', value: 0.08 }
];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(Math.round(v));
}

function fmtFull(n) {
  return (Number(n) || 0).toLocaleString('en-US');
}

function fmtUsd(n) {
  const v = Number(n) || 0;
  if (v === 0) return '$0.00';
  if (v < 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}

function fmtRate(n) {
  return n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `${Number(n).toFixed(1)}%`;
}

function fmtThreshold(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(2) : '0.30';
}

function simulatePassRate(nouls, threshold) {
  if (!Array.isArray(nouls) || nouls.length === 0) return null;
  const th = Number(threshold);
  if (!Number.isFinite(th)) return null;
  let pass = 0;
  for (const x of nouls) {
    if (Number(x) >= th) pass++;
  }
  return {
    pass,
    total: nouls.length,
    rate: Math.round((pass / nouls.length) * 1000) / 10
  };
}

export async function mount(container, ctx = {}) {
  const api = ctx.api || defaultApi;

  container.innerHTML = `
    <div class="dg-hero">
      <label class="dg-switch-wrap" for="dgEnabled">
        <input type="checkbox" id="dgEnabled" class="dg-switch-input">
        <span class="dg-switch-track" aria-hidden="true"><span class="dg-switch-thumb"></span></span>
        <span class="dg-switch-meta">
          <span class="dg-switch-title">启用决策模型门限</span>
          <span class="meta" id="dgHeroSub">在唤醒主模型前用低成本 Decisions API 过滤闲聊噪音</span>
        </span>
      </label>
      <div class="dg-hero-actions">
        <span id="dgStatusBadge" class="pill">加载中…</span>
        <button type="button" id="dgRefresh" class="small">刷新统计</button>
      </div>
    </div>
    <div id="dgMsg" class="dg-msg meta" role="status" aria-live="polite"></div>

    <div id="dgKpis" class="dg-kpi-grid"></div>

    <div class="dg-panel">
      <div class="dg-panel-hd">
        <div>
          <div class="dg-panel-title">全局放行阈值与实时仿真</div>
          <div class="meta">模型输出 <code>noul</code>（0~1，越高越需要回复）≥ 阈值时放行给主模型；越低放行率越高，越高越省 Token。</div>
        </div>
        <div class="dg-presets" id="dgPresets"></div>
      </div>
      <div class="dg-slider-row">
        <input type="range" id="dgThresholdRange" class="dg-range" min="0.05" max="0.90" step="0.01" value="0.12" aria-label="全局放行阈值滑块">
        <div class="dg-num-group">
          <input type="number" id="dgThresholdInput" class="dg-num-input" min="0.01" max="0.99" step="0.01" value="0.12" aria-label="全局放行阈值数值">
          <button type="button" id="dgThresholdSave" class="small primary">保存阈值</button>
          <button type="button" id="dgThresholdReset" class="small" hidden>还原</button>
        </div>
      </div>
      <div id="dgSimBox" class="dg-sim-box"></div>
    </div>

    <div class="dg-panel">
      <div class="dg-panel-hd">
        <div>
          <div class="dg-panel-title">唤醒评分（noul）区间频率分布</div>
          <div class="meta" id="dgReasonHint">正在读取最近 24 小时的样本…</div>
        </div>
        <div class="dg-hist-controls">
          <label class="dg-sample-filter">
            <span>时段</span>
            <select id="dgSampleHours">
              <option value="24">最近 24 小时</option>
              <option value="12">最近 12 小时</option>
              <option value="6">最近 6 小时</option>
              <option value="3">最近 3 小时</option>
              <option value="1">最近 1 小时</option>
            </select>
          </label>
          <label class="dg-sample-filter">
            <span>会话</span>
            <select id="dgSampleSession"><option value="">全部会话</option></select>
          </label>
          <div class="tk-range-group" id="dgHistStep" role="group" aria-label="区间步长">
            <button type="button" class="tk-range-btn active" data-dg-bins="20">0.05 档</button>
            <button type="button" class="tk-range-btn" data-dg-bins="10">0.10 档</button>
          </div>
        </div>
      </div>
      <div id="dgReasonChips" class="dg-reason-chips"></div>
      <div id="dgHistWrap" class="dg-hist-wrap"></div>
    </div>

    <div class="dg-panel">
      <div class="dg-panel-hd">
        <div>
          <div class="dg-panel-title">按会话统计与独立配置</div>
          <div class="meta">可为群聊或私聊单独设置阈值、附加提示词，或关闭门限。保存后即时生效。</div>
        </div>
      </div>
      <div id="dgGroupTableWrap" class="dg-table-wrap"></div>
      <div class="dg-add-override">
        <input type="text" id="dgAddKey" placeholder="添加会话覆盖，如 group:123456789" style="width:220px">
        <input type="number" id="dgAddTh" min="0.01" max="0.99" step="0.01" placeholder="阈值（选填）" style="width:110px">
        <input type="text" id="dgAddInst" placeholder="单群附加提示词（选填）" style="flex:1;min-width:180px">
        <button type="button" id="dgAddBtn" class="small">添加覆盖</button>
      </div>
    </div>

    <details class="ctx-shared dg-collapse" id="dgDaysPanel">
      <summary>
        <span class="dg-sum-left"><span>近期逐日门限开销</span><span class="meta" id="dgDaysSummary">—</span></span>
      </summary>
      <div id="dgDaysTableWrap" class="dg-collapse-body"></div>
    </details>

    <details class="ctx-shared dg-collapse" id="dgAdvPanel">
      <summary>
        <span class="dg-sum-left"><span>高级参数与连接配置</span><span class="meta" id="dgAdvSummary">—</span></span>
      </summary>
      <div class="dg-collapse-body">
        <div class="dg-adv-grid">
          <label class="dg-field">
            <span>模型名称</span>
            <input type="text" id="dgModel" placeholder="gemini-decision-1">
          </label>
          <label class="dg-field">
            <span>超时时间 (ms)</span>
            <input type="number" id="dgTimeoutMs" min="300" max="15000" step="100">
          </label>
          <label class="dg-field">
            <span>最近历史条数</span>
            <input type="number" id="dgRecentLimit" min="0" max="30" step="1">
          </label>
          <label class="dg-field">
            <span>未读上下文条数</span>
            <input type="number" id="dgUnreadLimit" min="1" max="30" step="1">
          </label>
          <label class="dg-field dg-field-wide">
            <span>代理地址（留空直连）</span>
            <input type="text" id="dgProxy" placeholder="http://127.0.0.1:7897">
          </label>
          <label class="dg-field dg-field-wide">
            <span>API Endpoint</span>
            <input type="text" id="dgEndpoint" placeholder="https://generativelanguage.googleapis.com/v1beta/decisions">
          </label>
          <label class="dg-field dg-field-wide">
            <span>Gemini API Key（脱敏保护，留空保留已保存密钥）</span>
            <div class="dg-key-row">
              <input type="password" id="dgApiKey" autocomplete="new-password" placeholder="输入新 API Key 以覆盖">
              <button type="button" id="dgClearKey" class="small" hidden>清除已存 Key</button>
            </div>
            <span class="meta" id="dgKeyHint"></span>
          </label>
          <label class="dg-field dg-field-wide">
            <span>全局附加判断规则（customInstructions）</span>
            <textarea id="dgCustomInst" rows="2" placeholder="可选：给决策模型的额外偏好说明，例如对特定话题更积极或更克制"></textarea>
          </label>
        </div>
        <div class="dg-adv-footer">
          <label class="dg-check-inline">
            <input type="checkbox" id="dgGateDirect">
            <span>直呼消息（@/私聊/叫名字/提问）也经门限评估（默认关闭，建议关闭以免漏回直呼）</span>
          </label>
          <button type="button" id="dgAdvSave" class="small primary">保存高级配置</button>
        </div>
      </div>
    </details>
  `;

  const elEnabled = container.querySelector('#dgEnabled');
  const elStatusBadge = container.querySelector('#dgStatusBadge');
  const elMsg = container.querySelector('#dgMsg');
  const elKpis = container.querySelector('#dgKpis');
  const elPresets = container.querySelector('#dgPresets');
  const elRange = container.querySelector('#dgThresholdRange');
  const elInput = container.querySelector('#dgThresholdInput');
  const elThSave = container.querySelector('#dgThresholdSave');
  const elThReset = container.querySelector('#dgThresholdReset');
  const elSimBox = container.querySelector('#dgSimBox');
  const elGroupWrap = container.querySelector('#dgGroupTableWrap');
  const elReasonChips = container.querySelector('#dgReasonChips');
  const elHistWrap = container.querySelector('#dgHistWrap');
  const elSampleHours = container.querySelector('#dgSampleHours');
  const elSampleSession = container.querySelector('#dgSampleSession');
  const elHistStep = container.querySelector('#dgHistStep');
  const elReasonHint = container.querySelector('#dgReasonHint');
  const elDaysSummary = container.querySelector('#dgDaysSummary');
  const elDaysWrap = container.querySelector('#dgDaysTableWrap');
  const elAdvSummary = container.querySelector('#dgAdvSummary');

  const elModel = container.querySelector('#dgModel');
  const elTimeoutMs = container.querySelector('#dgTimeoutMs');
  const elRecentLimit = container.querySelector('#dgRecentLimit');
  const elUnreadLimit = container.querySelector('#dgUnreadLimit');
  const elProxy = container.querySelector('#dgProxy');
  const elEndpoint = container.querySelector('#dgEndpoint');
  const elApiKey = container.querySelector('#dgApiKey');
  const elClearKey = container.querySelector('#dgClearKey');
  const elKeyHint = container.querySelector('#dgKeyHint');
  const elCustomInst = container.querySelector('#dgCustomInst');
  const elGateDirect = container.querySelector('#dgGateDirect');
  const elAdvSave = container.querySelector('#dgAdvSave');

  let state = null;
  let thresholdDirty = false;
  let advDirty = false;
  let groupEditingDirty = false;
  let histBins = 20; // 20 (0.05) | 10 (0.10)
  let histReason = 'all'; // 'all' or specific wake reason when r.nouls available
  let refreshId = 0;
  let busy = false;
  let msgTimer = null;

  function showMsg(text, tone = 'info') {
    if (!elMsg) return;
    clearTimeout(msgTimer);
    elMsg.textContent = text || '';
    elMsg.className = `dg-msg meta${tone === 'ok' ? ' is-ok' : tone === 'err' ? ' is-err' : ''}`;
    if (text) {
      msgTimer = setTimeout(() => {
        if (elMsg.textContent === text) elMsg.textContent = '';
      }, 5000);
    }
  }

  function syncCardSummary(data) {
    window.__CONSOLE_CARD_STATE__ = window.__CONSOLE_CARD_STATE__ || {};
    const cfg = data?.config || {};
    const samples = data?.overview || data?.samples || {};
    const th = fmtThreshold(cfg.threshold);
    let statusText = '已关闭';
    let attention = false;
    if (cfg.enabled) {
      if (!cfg.hasApiKey) {
        statusText = `已启用（缺少 API Key） · 阈值 ${th}`;
        attention = true;
      } else {
        const rate = samples.modelAllowRate !== null && samples.modelAllowRate !== undefined
          ? ` · 放行率 ${Number(samples.modelAllowRate).toFixed(1)}%`
          : '';
        statusText = `已启用 · 阈值 ${th}${rate}`;
      }
    } else {
      statusText = `已关闭 · 阈值 ${th}`;
    }
    window.__CONSOLE_CARD_STATE__['18'] = { statusText, attention };
    window.refreshSummaries?.();
  }

  function renderPresets(activeVal) {
    const cur = Number(activeVal);
    elPresets.innerHTML = THRESHOLD_PRESETS.map((p) => {
      const isCur = Math.abs(cur - p.value) < 0.005;
      return `<button type="button" class="dg-preset-chip${isCur ? ' active' : ''}" data-preset="${p.value}">${esc(p.label)}</button>`;
    }).join('');
  }

  function periodLabel(samples) {
    return `最近 ${samples?.windowHours || 24} 小时`;
  }

  function sessionLabel(samples) {
    if (samples?.session === 'standard') return '普通群';
    if (!samples?.session) return '全部会话';
    return samples.byKey?.find((row) => row.key === samples.session)?.displayName || samples.session;
  }

  function renderSessionFilter(samples) {
    const rows = samples?.byKey || [];
    const options = (prefix, label) => {
      const group = rows.filter((row) => row.key.startsWith(prefix));
      if (!group.length) return '';
      return `<optgroup label="${label}">${group.map((row) => {
        const id = row.key.slice(prefix.length);
        const name = row.displayName && row.displayName !== row.key ? `${row.displayName} · ${id}` : id;
        return `<option value="${esc(row.key)}">${esc(name)}</option>`;
      }).join('')}</optgroup>`;
    };
    elSampleSession.innerHTML = `<option value="">全部会话</option><option value="standard">普通群（跟随全局）</option>${options('group:', '群聊')}${options('private:', '私聊')}`;
    elSampleSession.value = samples?.session || '';
  }

  function renderSimulation(draftVal) {
    const samples = state?.samples || {};
    const cfg = state?.config || {};
    const std = Array.isArray(samples.standardNouls) ? samples.standardNouls : [];
    const all = Array.isArray(samples.allNouls) ? samples.allNouls : [];
    const useStandard = !samples.session && std.length > 0;
    const pool = useStandard ? std : all;
    const scopeLabel = `${periodLabel(samples)}${useStandard ? '普通群' : sessionLabel(samples)}样本`;

    const val = Math.min(0.99, Math.max(0.01, Number(draftVal) || cfg.threshold || 0.3));
    const sim = simulatePassRate(pool, val);
    const savedSim = simulatePassRate(pool, cfg.threshold);
    const changed = Math.abs(val - (Number(cfg.threshold) || 0.3)) >= 0.005;

    elThReset.hidden = !changed;
    renderPresets(val);

    if (!sim) {
      elSimBox.innerHTML = `
        <div class="dg-sim-text">当前阈值 <b>${esc(fmtThreshold(val))}</b>${changed ? `（已保存：${esc(fmtThreshold(cfg.threshold))}，尚未保存）` : '（当前生效）'} · ${esc(scopeLabel)}暂无有效评分。</div>
      `;
      renderHistogram(state, val);
      return;
    }

    const deltaText = changed && savedSim
      ? `（较已保存阈值 ${fmtThreshold(cfg.threshold)} 的 ${savedSim.rate.toFixed(1)}% ${sim.rate >= savedSim.rate ? '+' : ''}${(sim.rate - savedSim.rate).toFixed(1)}%）`
      : '（与当前已保存阈值一致）';
    const pctClamped = Math.min(100, Math.max(0, sim.rate));
    elSimBox.innerHTML = `
      <div class="dg-sim-head">
        <div class="dg-sim-text">
          ${changed ? '<span class="pill">未保存预览</span> ' : '<span class="pill g">当前生效</span> '}
          阈值 <b>${esc(fmtThreshold(val))}</b> 时，${esc(scopeLabel)}预计放行率 <b>${sim.rate.toFixed(1)}%</b>
          <span class="meta">（放行 ${sim.pass} / ${sim.total} 条 ${esc(deltaText)}）</span>
        </div>
      </div>
      <div class="dg-meter" aria-hidden="true">
        <div class="dg-meter-fill" style="width:${pctClamped}%"></div>
      </div>
    `;
    renderHistogram(state, val);
  }

  function renderKpis(data) {
    const samples = data?.samples || {};
    const usage = data?.usage || {};
    const sav = usage.savingsEstimate || null;

    const rateVal = samples.modelAllowRate !== null && samples.modelAllowRate !== undefined
      ? `${Number(samples.modelAllowRate).toFixed(1)}%`
      : '—';
    const rateSub = `${periodLabel(samples)} · ${sessionLabel(samples)} · 有效 ${fmtFull(samples.validCount)} 条`
      + (samples.totalCount > 0 ? ` · 含异常综合 ${fmtRate(samples.effectiveAllowRate)}` : '');

    const savVal = sav ? `${sav.conservativePct.toFixed(1)}% ~ ${sav.neutralPct.toFixed(1)}%` : '—';
    const savSub = sav
      ? `全局日均净省 ${fmtNum(sav.conservativeSavedTokensPerDay)} ~ ${fmtNum(sav.neutralSavedTokensPerDay)} · 拦截约 ${sav.estBlockedPerDay} 次/天`
      : '需累计门限调用与主会话用量后估算';

    const costVal = usage.totalInputTokens > 0 ? fmtNum(usage.totalInputTokens) : '0';
    const costSub = usage.totalCalls > 0
      ? `累计 ${fmtFull(usage.totalCalls)} 次 · 官方约 ${fmtUsd(usage.totalCostUsd)}（日均 ${fmtUsd(usage.avgCostPerDayUsd)}）`
      : '累计 0 次调用';

    const errVal = usage.totalCalls > 0 ? `${Number(usage.errorRate || 0).toFixed(1)}%` : '0.0%';
    const errSub = `历史失败 ${fmtFull(usage.totalFailures || 0)} 次 · 样本 fail-open ${samples.failOpenCount || 0} / fail-close ${samples.failCloseCount || 0}`;

    elKpis.innerHTML = `
      <div class="dg-kpi">
        <div class="dg-kpi-label">模型放行率</div>
        <div class="dg-kpi-val">${esc(rateVal)}</div>
        <div class="dg-kpi-sub">${esc(rateSub)}</div>
      </div>
      <div class="dg-kpi">
        <div class="dg-kpi-label">预计净省主模型 Token</div>
        <div class="dg-kpi-val">${esc(savVal)}</div>
        <div class="dg-kpi-sub">${esc(savSub)}</div>
      </div>
      <div class="dg-kpi">
        <div class="dg-kpi-label">门限自身 Token 开销</div>
        <div class="dg-kpi-val">${esc(costVal)}</div>
        <div class="dg-kpi-sub">${esc(costSub)}</div>
      </div>
      <div class="dg-kpi">
        <div class="dg-kpi-label">调用异常 / 代理故障率</div>
        <div class="dg-kpi-val">${esc(errVal)}</div>
        <div class="dg-kpi-sub">${esc(errSub)}</div>
      </div>
    `;
  }

  function renderReasonChips(data) {
    const list = Array.isArray(data?.samples?.byReason) ? data.samples.byReason : [];
    const hasReasonNouls = list.some((r) => Array.isArray(r.nouls) && r.nouls.length > 0);
    if (histReason !== 'all' && !list.some((r) => r.reason === histReason && r.nouls?.length)) histReason = 'all';
    if (!list.length) {
      elReasonChips.innerHTML = '';
      return;
    }
    const totalAll = Number(data?.samples?.validCount) || 0;
    const allChip = hasReasonNouls
      ? `<button type="button" class="dg-reason-chip${histReason === 'all' ? ' active' : ''}" data-dg-reason="all">
           <span>全部类型</span><b>${fmtFull(totalAll)}</b>
         </button>`
      : '';
    const chips = list.map((r) => {
      const label = REASON_LABELS[r.reason] || r.reason;
      const canFilter = hasReasonNouls && Array.isArray(r.nouls) && r.nouls.length > 0;
      const active = canFilter && histReason === r.reason;
      const tip = `${label} (${r.reason})：有效 ${r.valid} · 放行 ${r.allow} / 拦截 ${r.block} · 异常放行 ${r.failOpen} / 拦截 ${r.failClose}`;
      if (canFilter) {
        return `<button type="button" class="dg-reason-chip${active ? ' active' : ''}" data-dg-reason="${esc(r.reason)}" title="${esc(tip)}">
          <span>${esc(label)}</span><b>${fmtFull(r.valid)}</b><span class="dg-rc-rate">${esc(fmtRate(r.modelAllowRate))}</span>
        </button>`;
      }
      return `<span class="dg-reason-chip readonly" title="${esc(tip)}">
        <span>${esc(label)}</span><b>${fmtFull(r.valid)}</b><span class="dg-rc-rate">${esc(fmtRate(r.modelAllowRate))}</span>
      </span>`;
    }).join('');
    elReasonChips.innerHTML = allChip + chips;
  }

  function resolveHistogramPool(data) {
    const samples = data?.samples || {};
    const row = samples.byKey?.find((item) => item.key === samples.session);
    const override = row?.isOverride
      ? (row.override?.enabled === false ? ' · 会话门限已关闭' : ` · 独立阈值 ${fmtThreshold(row.effectiveThreshold)}`)
      : '';
    const scopeText = `${periodLabel(samples)} · ${sessionLabel(samples)}${override}`;
    const list = Array.isArray(samples.byReason) ? samples.byReason : [];
    if (histReason !== 'all') {
      const found = list.find((r) => r.reason === histReason && Array.isArray(r.nouls));
      if (found) {
        return {
          nouls: found.nouls,
          scopeText: `${scopeText} · ${REASON_LABELS[found.reason] || found.reason}`
        };
      }
    }
    return { nouls: Array.isArray(samples.allNouls) ? samples.allNouls : [], scopeText };
  }

  function renderHistogram(data, thresholdOverride) {
    if (!data) return;
    const cfg = data?.config || {};
    const th = Number.isFinite(Number(thresholdOverride))
      ? Math.min(0.99, Math.max(0.01, Number(thresholdOverride)))
      : (Number(cfg.threshold) || 0.3);

    const { nouls, scopeText } = resolveHistogramPool(data);
    const { bins, valid } = buildHistogramBins(nouls, histBins, th);

    if (!valid) {
      elReasonHint.textContent = `${scopeText} · 0 条有效评分`;
      elHistWrap.innerHTML = '<div class="meta" style="padding:14px 0">当前筛选下暂无唤醒评分。</div>';
      return;
    }

    const sorted = [...nouls].map(Number).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const allowTotal = bins.reduce((s, b) => s + b.allow, 0);
    const allowRate = Math.round((allowTotal / valid) * 1000) / 10;
    elReasonHint.textContent = `${scopeText} · ${fmtFull(valid)} 条有效评分 · 中位数 ${median.toFixed(2)} · 点击柱体预览阈值`;

    const W = 800;
    const H = 228;
    const padL = 42;
    const padR = 16;
    const padT = 30;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxBin = Math.max(1, ...bins.map((b) => b.total));
    const yCeil = niceCeiling(maxBin, 4);
    const yOf = (v) => padT + plotH - (Math.max(0, v) / yCeil) * plotH;
    const baseY = padT + plotH;
    const slotW = plotW / bins.length;
    const barW = Math.max(8, Math.min(44, slotW * 0.72));

    // 水平网格线与左侧频次刻度
    const gridLines = [];
    for (let i = 0; i <= 4; i++) {
      const val = Math.round((yCeil / 4) * i);
      const y = yOf(val);
      gridLines.push(`
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"
          stroke="var(--card-border)" stroke-dasharray="${i === 0 ? '' : '3 3'}" opacity="${i === 0 ? '0.9' : '0.65'}" />
        <text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="dg-hist-axis">${val}</text>
      `);
    }

    // 柱体与交互热区
    const colBgs = [];
    const bars = [];
    const hits = [];
    const xTicks = [];

    for (const b of bins) {
      const cx = padL + (b.idx + 0.5) * slotW;
      const bx = cx - barW / 2;
      colBgs.push(`<rect class="tk-col-bg" data-idx="${b.idx}" x="${(padL + b.idx * slotW + 1).toFixed(1)}" y="${padT}" width="${Math.max(2, slotW - 2).toFixed(1)}" height="${plotH}" rx="5" />`);

      if (b.total > 0) {
        const totalH = Math.max(2, baseY - yOf(b.total));
        if (b.allow > 0 && b.block > 0) {
          // 跨阈值区间：下方拦截（灰蓝）+ 上方放行（青绿），精确反映区间内拆分
          const blockH = (b.block / b.total) * totalH;
          const allowH = Math.max(1.5, totalH - blockH);
          const blockY = baseY - blockH;
          const allowY = blockY - allowH;
          bars.push(`<rect x="${bx.toFixed(1)}" y="${blockY.toFixed(1)}" width="${barW.toFixed(1)}" height="${blockH.toFixed(1)}" fill="url(#dgBarBlock)" />`);
          bars.push(`<path d="${topRoundedBarPath(bx, allowY, barW, allowH, 4)}" fill="url(#dgBarAllow)" />`);
        } else {
          const fillId = b.allow > 0 ? 'dgBarAllow' : 'dgBarBlock';
          const yTop = baseY - totalH;
          bars.push(`<path d="${topRoundedBarPath(bx, yTop, barW, totalH, 4)}" fill="url(#${fillId})" />`);
        }
        if (b.total >= yCeil * 0.08 || bins.length <= 10) {
          const labelY = Math.max(padT + 10, baseY - totalH - 4);
          bars.push(`<text x="${cx.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" class="dg-hist-val">${b.total}</text>`);
        }
      }

      hits.push(`<rect class="tk-hit dg-hist-hit" data-idx="${b.idx}" x="${(padL + b.idx * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH + padB}" fill="transparent" />`);
    }

    // X 轴区间边界刻度（每 0.10 标一个，清晰不拥挤）
    for (let t = 0; t <= 10; t++) {
      const tx = padL + (t / 10) * plotW;
      xTicks.push(`
        <line x1="${tx.toFixed(1)}" y1="${baseY}" x2="${tx.toFixed(1)}" y2="${baseY + 4}" stroke="var(--card-border)" />
        <text x="${tx.toFixed(1)}" y="${baseY + 18}" text-anchor="middle" class="dg-hist-axis">${(t / 10).toFixed(1)}</text>
      `);
    }

    // 当前阈值竖线与顶部标签
    const thX = padL + th * plotW;
    const thBadgeText = `阈值 ${th.toFixed(2)} · 放行 ${allowRate.toFixed(1)}%`;
    const badgeW = 148;
    const badgeX = Math.max(padL + 2, Math.min(W - padR - badgeW - 2, thX - badgeW / 2));

    elHistWrap.innerHTML = `
      <div class="dg-hist-legend">
        <span><i class="dg-leg-dot block"></i>拦截区间（noul &lt; ${esc(th.toFixed(2))}，共 ${fmtFull(valid - allowTotal)} 次）</span>
        <span><i class="dg-leg-dot allow"></i>放行区间（noul ≥ ${esc(th.toFixed(2))}，共 ${fmtFull(allowTotal)} 次 / ${allowRate.toFixed(1)}%）</span>
      </div>
      <div class="tk-chart-stage dg-hist-stage">
        <svg viewBox="0 0 ${W} ${H}" class="dg-hist-svg" role="img" aria-label="唤醒评分 noul 区间频率柱状图">
          <defs>
            <linearGradient id="dgBarBlock" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#94a3b8" stop-opacity="0.88" />
              <stop offset="100%" stop-color="#64748b" stop-opacity="0.58" />
            </linearGradient>
            <linearGradient id="dgBarAllow" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#10b981" stop-opacity="0.96" />
              <stop offset="100%" stop-color="#059669" stop-opacity="0.72" />
            </linearGradient>
          </defs>
          ${gridLines.join('')}
          ${colBgs.join('')}
          ${bars.join('')}
          ${xTicks.join('')}
          <line x1="${thX.toFixed(1)}" y1="${padT - 4}" x2="${thX.toFixed(1)}" y2="${baseY}"
            stroke="#f59e0b" stroke-width="2" stroke-dasharray="4 3" />
          <g transform="translate(${badgeX.toFixed(1)}, 4)">
            <rect x="0" y="0" width="${badgeW}" height="20" rx="10" fill="rgba(245, 158, 11, 0.16)" stroke="#f59e0b" stroke-width="1" />
            <text x="${badgeW / 2}" y="13.5" text-anchor="middle" class="dg-hist-th-lbl">${esc(thBadgeText)}</text>
          </g>
          ${hits.join('')}
        </svg>
        <div class="tk-tooltip" aria-hidden="true"></div>
      </div>
    `;

    // 绑定悬浮详情与点击柱体试探阈值
    const stage = elHistWrap.querySelector('.dg-hist-stage');
    const tip = elHistWrap.querySelector('.tk-tooltip');
    if (stage && tip) {
      let activeIdx = -1;
      const clearHover = () => {
        if (activeIdx >= 0) {
          stage.querySelector(`.tk-col-bg[data-idx="${activeIdx}"]`)?.classList.remove('active');
          activeIdx = -1;
        }
        tip.classList.remove('show');
      };
      const tooltipHtmlFor = (idx) => {
        const b = bins[idx];
        if (!b) return '';
        const pct = ((b.total / valid) * 100).toFixed(1);
        const rangeLabel = `[${b.low.toFixed(2)}, ${b.high.toFixed(2)}${idx === bins.length - 1 ? ']' : ')'}`;
        const simAtLow = simulatePassRate(nouls, b.low);
        const stateBadge = b.total === 0
          ? '<span class="tk-tip-delta flat">无样本</span>'
          : b.allow === b.total
            ? '<span class="tk-tip-delta down">全部放行</span>'
            : b.block === b.total
              ? '<span class="tk-tip-delta flat">全部拦截</span>'
              : '<span class="tk-tip-delta up">跨阈值拆分</span>';
        return `
          <div class="tk-tip-head"><b>区间 ${esc(rangeLabel)}</b>${stateBadge}</div>
          <div class="tk-tip-big">${fmtFull(b.total)} <small>次（占 ${pct}%）</small></div>
          <div class="tk-tip-row"><span><i style="background:#10b981"></i>当前阈值放行</span><b>${fmtFull(b.allow)} 次</b></div>
          <div class="tk-tip-row"><span><i style="background:#94a3b8"></i>当前阈值拦截</span><b>${fmtFull(b.block)} 次</b></div>
          ${simAtLow ? `<div class="tk-tip-row sep"><span>若阈值设为 ${b.low.toFixed(2)}</span><b>预计放行 ${simAtLow.rate.toFixed(1)}%</b></div>` : ''}
        `;
      };
      stage.addEventListener('mousemove', (e) => {
        const hit = e.target?.closest?.('.dg-hist-hit');
        if (!hit) { clearHover(); return; }
        const idx = Number(hit.getAttribute('data-idx'));
        if (!Number.isFinite(idx)) return;
        if (activeIdx !== idx) {
          if (activeIdx >= 0) stage.querySelector(`.tk-col-bg[data-idx="${activeIdx}"]`)?.classList.remove('active');
          stage.querySelector(`.tk-col-bg[data-idx="${idx}"]`)?.classList.add('active');
          activeIdx = idx;
          tip.innerHTML = tooltipHtmlFor(idx);
        }
        tip.classList.add('show');
        const rect = stage.getBoundingClientRect();
        const tipW = tip.offsetWidth || 210;
        const tipH = tip.offsetHeight || 110;
        let left = e.clientX - rect.left + 14;
        if (left + tipW > rect.width - 8) left = e.clientX - rect.left - tipW - 14;
        left = Math.max(8, Math.min(rect.width - tipW - 8, left));
        let top = e.clientY - rect.top - tipH * 0.45;
        top = Math.max(6, Math.min(rect.height - tipH - 6, top));
        tip.style.left = `${Math.round(left)}px`;
        tip.style.top = `${Math.round(top)}px`;
      });
      stage.addEventListener('mouseleave', clearHover);
      stage.addEventListener('click', (e) => {
        const hit = e.target?.closest?.('.dg-hist-hit');
        if (!hit) return;
        const idx = Number(hit.getAttribute('data-idx'));
        const b = bins[idx];
        if (!b) return;
        const nextTh = Math.min(0.99, Math.max(0.01, Math.round(b.low * 100) / 100));
        thresholdDirty = true;
        elRange.value = String(Math.min(0.90, Math.max(0.05, nextTh)));
        elInput.value = fmtThreshold(nextTh);
        renderSimulation(nextTh);
      });
    }
  }

  function renderGroups(data) {
    const list = Array.isArray(data?.samples?.byKey) ? data.samples.byKey : [];
    const globalTh = Number(data?.config?.threshold) || 0.3;
    if (!list.length) {
      elGroupWrap.innerHTML = '<div class="meta">暂无群聊记录，可在下方手动添加单群覆盖。</div>';
      return;
    }

    const rows = list.map((g) => {
      const mode = !g.isOverride
        ? 'inherit'
        : (g.override?.enabled === false ? 'disabled' : 'custom');
      const thVal = g.override?.threshold !== undefined ? g.override.threshold : g.effectiveThreshold;
      const instVal = g.override?.customInstructions ?? '';
      const sim = simulatePassRate(g.nouls, mode === 'custom' ? thVal : globalTh);
      const simText = mode === 'disabled'
        ? '本群关闭'
        : sim
          ? `${sim.rate.toFixed(1)}% (${sim.pass}/${sim.total})`
          : (g.valid > 0 ? fmtRate(g.modelAllowRate) : '—');
      const showSubKey = g.displayName && g.displayName !== g.key;
      return `
        <tr data-dg-key="${esc(g.key)}">
          <td>
            <div class="dg-grp-name">${esc(g.displayName || g.key)}</div>
            ${showSubKey ? `<div class="dg-grp-key">${esc(g.key)}</div>` : ''}
          </td>
          <td class="num">${g.valid > 0 ? `${fmtFull(g.allow)} / ${fmtFull(g.valid)}` : '—'}</td>
          <td class="num">
            <span class="dg-grp-sim">${esc(simText)}</span>
          </td>
          <td>
            <select class="dg-grp-mode" aria-label="单群模式">
              <option value="inherit"${mode === 'inherit' ? ' selected' : ''}>跟随全局 (${esc(fmtThreshold(globalTh))})</option>
              <option value="custom"${mode === 'custom' ? ' selected' : ''}>独立阈值</option>
              <option value="disabled"${mode === 'disabled' ? ' selected' : ''}>本群关闭门限</option>
            </select>
          </td>
          <td>
            <input type="number" class="dg-grp-th" min="0.01" max="0.99" step="0.01" value="${esc(fmtThreshold(thVal))}" ${mode !== 'custom' ? 'disabled' : ''} aria-label="单群阈值">
          </td>
          <td>
            <input type="text" class="dg-grp-inst" value="${esc(instVal)}" placeholder="${mode === 'custom' ? '附加规则（选填）' : '跟随全局'}" ${mode !== 'custom' ? 'disabled' : ''} aria-label="单群附加规则">
          </td>
          <td class="dg-grp-ops">
            <button type="button" class="small dg-grp-save">保存</button>
            ${g.isOverride ? '<button type="button" class="small dg-grp-clear">恢复全局</button>' : ''}
          </td>
        </tr>
      `;
    }).join('');

    elGroupWrap.innerHTML = `
      <table class="tk-table dg-grp-table">
        <thead>
          <tr>
            <th>会话</th>
            <th class="num">${periodLabel(data?.samples)}放行 / 样本</th>
            <th class="num">预计放行率</th>
            <th>门限策略</th>
            <th>独立阈值</th>
            <th>单群附加规则</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  function renderDays(data) {
    const days = Array.isArray(data?.usage?.recentDays) ? data.usage.recentDays : [];
    if (!days.length) {
      elDaysSummary.textContent = '暂无逐日记录';
      elDaysWrap.innerHTML = '<div class="meta">暂无决策模型逐日调用记录。</div>';
      return;
    }
    elDaysSummary.textContent = `最近 ${days.length} 天 · 日均 ${fmtFull(data.usage.avgCallsPerDay)} 次 / ${fmtUsd(data.usage.avgCostPerDayUsd)}`;
    const rows = days.map((d) => {
      const errRate = d.calls > 0 ? ((d.failures / d.calls) * 100).toFixed(1) + '%' : '0.0%';
      return `
        <tr>
          <td>${esc(d.date)}</td>
          <td class="num">${fmtFull(d.calls)}</td>
          <td class="num">${fmtFull(d.failures)}</td>
          <td class="num">${esc(errRate)}</td>
          <td class="num">${fmtNum(d.input)}</td>
          <td class="num">${esc(fmtUsd(d.costUsd))}</td>
        </tr>
      `;
    }).join('');
    elDaysWrap.innerHTML = `
      <table class="tk-table">
        <thead>
          <tr>
            <th>日期</th>
            <th class="num">总调用</th>
            <th class="num">失败</th>
            <th class="num">失败率</th>
            <th class="num">输入 Token</th>
            <th class="num">官方估算</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  function renderAdvanced(data) {
    const cfg = data?.config || {};
    elAdvSummary.textContent = `${cfg.model || 'gemini-decision-1'} · 超时 ${cfg.timeoutMs || 5000}ms${cfg.proxy ? ' · 已配代理' : ' · 直连'}${cfg.hasApiKey ? '' : ' · 未配 Key'}`;
    if (advDirty) return;
    elModel.value = cfg.model || 'gemini-decision-1';
    elTimeoutMs.value = String(cfg.timeoutMs ?? 5000);
    elRecentLimit.value = String(cfg.recentLimit ?? 8);
    elUnreadLimit.value = String(cfg.unreadLimit ?? 10);
    elProxy.value = cfg.proxy || '';
    elEndpoint.value = cfg.endpoint || '';
    elCustomInst.value = cfg.customInstructions || '';
    elGateDirect.checked = cfg.gateDirect === true;
    elApiKey.value = '';
    elClearKey.hidden = !cfg.hasConfigApiKey;
    if (cfg.hasConfigApiKey) {
      elKeyHint.textContent = `当前已保存 config.json 密钥：${cfg.apiKeyPreview || '******'}（留空保存不会清除）`;
    } else if (cfg.hasEnvApiKey) {
      elKeyHint.textContent = '当前使用环境变量 GEMINI_API_KEY。';
    } else {
      elKeyHint.textContent = '未配置 API Key：启用后会在缺少密钥时自动 fail-open 放行。';
    }
  }

  function renderAll(data) {
    state = data;
    const cfg = data?.config || {};

    elEnabled.checked = cfg.enabled === true;
    if (cfg.enabled) {
      elStatusBadge.className = cfg.hasApiKey ? 'pill g' : 'pill';
      elStatusBadge.textContent = cfg.hasApiKey
        ? `已启用 · 阈值 ${fmtThreshold(cfg.threshold)}`
        : '已启用（未配 API Key）';
    } else {
      elStatusBadge.className = 'pill';
      elStatusBadge.textContent = '已关闭';
    }

    if (!thresholdDirty) {
      const th = Number(cfg.threshold) || 0.3;
      elRange.value = String(Math.min(0.90, Math.max(0.05, th)));
      elInput.value = fmtThreshold(th);
    }
    renderSessionFilter(data.samples);
    renderReasonChips(data);
    renderSimulation(elInput.value);
    renderKpis(data);
    if (!groupEditingDirty) renderGroups(data);
    renderDays(data);
    renderAdvanced(data);
    syncCardSummary(data);
  }

  async function refresh({ forceFields = false } = {}) {
    if (forceFields) {
      thresholdDirty = false;
      advDirty = false;
      groupEditingDirty = false;
    }
    const requestId = ++refreshId;
    const params = new URLSearchParams({ hours: elSampleHours.value || '24' });
    if (elSampleSession.value) params.set('session', elSampleSession.value);
    try {
      const data = await api(`/api/socialV2/decision-gate?${params}`);
      if (requestId !== refreshId) return false;
      if (!data?.ok) throw new Error(data?.error || '未知错误');
      renderAll(data);
      return true;
    } catch (err) {
      if (requestId === refreshId) showMsg(`读取失败：${err?.message || err}`, 'err');
      return false;
    }
  }

  async function saveDecisionGatePatch(patch, okText) {
    if (busy) return false;
    busy = true;
    try {
      const res = await api('/api/socialV2/config', 'POST', { replyGate: { decisionGate: patch } });
      if (!res?.ok) {
        showMsg(`保存失败：${res?.error || '未知错误'}`, 'err');
        return false;
      }
      showMsg(okText || '✅ 已保存并立即生效', 'ok');
      await refresh({ forceFields: true });
      return true;
    } catch (err) {
      showMsg(`保存失败：${err?.message || err}`, 'err');
      return false;
    } finally {
      busy = false;
    }
  }

  // 总开关：即时切换并写盘+同步内存，失败回滚
  elEnabled.addEventListener('change', async () => {
    const next = elEnabled.checked;
    elEnabled.disabled = true;
    const ok = await saveDecisionGatePatch(
      { enabled: next },
      next ? '✅ 已开启决策模型门限（立即生效）' : '✅ 已关闭决策模型门限（主模型恢复直接唤醒）'
    );
    if (!ok) elEnabled.checked = !next;
    elEnabled.disabled = false;
  });

  // 刷新按钮
  container.querySelector('#dgRefresh').addEventListener('click', async () => {
    showMsg('正在刷新统计…');
    if (await refresh({ forceFields: true })) showMsg('✅ 统计已刷新', 'ok');
  });

  // 阈值滑块 & 数值输入双向同步 + 实时仿真
  elRange.addEventListener('input', () => {
    thresholdDirty = true;
    elInput.value = fmtThreshold(elRange.value);
    renderSimulation(elInput.value);
  });

  elInput.addEventListener('input', () => {
    thresholdDirty = true;
    const v = Number(elInput.value);
    if (Number.isFinite(v)) {
      elRange.value = String(Math.min(0.90, Math.max(0.05, v)));
      renderSimulation(v);
    }
  });

  elPresets.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (!btn) return;
    const v = Number(btn.dataset.preset);
    if (!Number.isFinite(v)) return;
    thresholdDirty = true;
    elRange.value = String(Math.min(0.90, Math.max(0.05, v)));
    elInput.value = fmtThreshold(v);
    renderSimulation(v);
  });

  elThReset.addEventListener('click', () => {
    const saved = Number(state?.config?.threshold) || 0.3;
    thresholdDirty = false;
    elRange.value = String(Math.min(0.90, Math.max(0.05, saved)));
    elInput.value = fmtThreshold(saved);
    renderSimulation(saved);
  });

  // 时段和会话刷新统计，保留尚未保存的输入。
  elSampleHours.addEventListener('change', () => refresh());
  elSampleSession.addEventListener('change', () => refresh());

  // 直方图步长和唤醒类型切换
  elHistStep.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dg-bins]');
    if (!btn) return;
    const n = Number(btn.dataset.dgBins);
    if (n !== 10 && n !== 20) return;
    histBins = n;
    elHistStep.querySelectorAll('[data-dg-bins]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.dgBins) === histBins);
    });
    renderHistogram(state, elInput.value);
  });

  elReasonChips.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-dg-reason]');
    if (!btn) return;
    histReason = btn.dataset.dgReason || 'all';
    renderReasonChips(state);
    renderHistogram(state, elInput.value);
  });

  elThSave.addEventListener('click', async () => {
    const v = Number(elInput.value);
    if (!Number.isFinite(v) || v < 0.01 || v > 0.99) {
      showMsg('阈值须在 0.01 ~ 0.99 之间', 'err');
      return;
    }
    elThSave.disabled = true;
    await saveDecisionGatePatch(
      { threshold: Math.round(v * 100) / 100 },
      `✅ 全局阈值已更新为 ${v.toFixed(2)}（立即生效）`
    );
    elThSave.disabled = false;
  });

  // 单群覆盖表格事件委托
  elGroupWrap.addEventListener('change', (e) => {
    const tr = e.target.closest('tr[data-dg-key]');
    if (!tr) return;
    groupEditingDirty = true;
    const modeSel = tr.querySelector('.dg-grp-mode');
    const thInp = tr.querySelector('.dg-grp-th');
    const instInp = tr.querySelector('.dg-grp-inst');
    const simEl = tr.querySelector('.dg-grp-sim');
    if (modeSel && thInp && instInp) {
      const mode = modeSel.value;
      const isCustom = mode === 'custom';
      thInp.disabled = !isCustom;
      instInp.disabled = !isCustom;
      const key = tr.dataset.dgKey;
      const rowData = (state?.samples?.byKey || []).find((x) => x.key === key);
      if (simEl && rowData) {
        if (mode === 'disabled') {
          simEl.textContent = '本群关闭';
        } else {
          const targetTh = isCustom ? Number(thInp.value) : Number(state?.config?.threshold || 0.3);
          const sim = simulatePassRate(rowData.nouls, targetTh);
          simEl.textContent = sim ? `${sim.rate.toFixed(1)}% (${sim.pass}/${sim.total})` : '—';
        }
      }
    }
  });

  elGroupWrap.addEventListener('input', (e) => {
    if (!e.target.classList.contains('dg-grp-th') && !e.target.classList.contains('dg-grp-inst')) return;
    groupEditingDirty = true;
    const tr = e.target.closest('tr[data-dg-key]');
    if (!tr || !e.target.classList.contains('dg-grp-th')) return;
    const key = tr.dataset.dgKey;
    const rowData = (state?.samples?.byKey || []).find((x) => x.key === key);
    const simEl = tr.querySelector('.dg-grp-sim');
    if (simEl && rowData) {
      const sim = simulatePassRate(rowData.nouls, Number(e.target.value));
      if (sim) simEl.textContent = `${sim.rate.toFixed(1)}% (${sim.pass}/${sim.total})`;
    }
  });

  elGroupWrap.addEventListener('click', async (e) => {
    const saveBtn = e.target.closest('.dg-grp-save');
    const clearBtn = e.target.closest('.dg-grp-clear');
    if (!saveBtn && !clearBtn) return;
    const tr = e.target.closest('tr[data-dg-key]');
    const key = tr?.dataset?.dgKey;
    if (!key) return;

    const nextOverrides = { ...(state?.config?.overrides || {}) };
    if (clearBtn) {
      delete nextOverrides[key];
      await saveDecisionGatePatch({ overrides: nextOverrides }, `✅ 已恢复 ${key} 跟随全局门限`);
      return;
    }

    const mode = tr.querySelector('.dg-grp-mode')?.value || 'inherit';
    if (mode === 'inherit') {
      delete nextOverrides[key];
      await saveDecisionGatePatch({ overrides: nextOverrides }, `✅ 已设置 ${key} 跟随全局门限`);
      return;
    }
    if (mode === 'disabled') {
      nextOverrides[key] = { enabled: false };
      await saveDecisionGatePatch({ overrides: nextOverrides }, `✅ 已对 ${key} 关闭决策门限`);
      return;
    }

    const th = Number(tr.querySelector('.dg-grp-th')?.value);
    const inst = String(tr.querySelector('.dg-grp-inst')?.value || '').trim();
    if (!Number.isFinite(th) || th < 0.01 || th > 0.99) {
      showMsg('单群阈值须在 0.01 ~ 0.99 之间', 'err');
      return;
    }
    const entry = { enabled: true, threshold: Math.round(th * 100) / 100 };
    if (inst) entry.customInstructions = inst;
    nextOverrides[key] = entry;
    await saveDecisionGatePatch({ overrides: nextOverrides }, `✅ 已保存 ${key} 独立阈值 ${entry.threshold.toFixed(2)}`);
  });

  // 手动新增单群覆盖
  container.querySelector('#dgAddBtn').addEventListener('click', async () => {
    const keyInp = container.querySelector('#dgAddKey');
    const thInp = container.querySelector('#dgAddTh');
    const instInp = container.querySelector('#dgAddInst');
    const key = String(keyInp.value || '').trim();
    if (!/^(group|private):\d+$/.test(key)) {
      showMsg('会话标识格式应为 group:群号 或 private:QQ号', 'err');
      return;
    }
    const thRaw = String(thInp.value || '').trim();
    const inst = String(instInp.value || '').trim();
    const entry = { enabled: true };
    if (thRaw) {
      const th = Number(thRaw);
      if (!Number.isFinite(th) || th < 0.01 || th > 0.99) {
        showMsg('阈值须在 0.01 ~ 0.99 之间', 'err');
        return;
      }
      entry.threshold = Math.round(th * 100) / 100;
    } else {
      entry.threshold = Number(state?.config?.threshold) || 0.3;
    }
    if (inst) entry.customInstructions = inst;
    const nextOverrides = { ...(state?.config?.overrides || {}), [key]: entry };
    const ok = await saveDecisionGatePatch({ overrides: nextOverrides }, `✅ 已添加 ${key} 独立覆盖`);
    if (ok) {
      keyInp.value = '';
      thInp.value = '';
      instInp.value = '';
    }
  });

  // 高级配置脏标记与保存
  for (const el of [elModel, elTimeoutMs, elRecentLimit, elUnreadLimit, elProxy, elEndpoint, elApiKey, elCustomInst, elGateDirect]) {
    el.addEventListener('input', () => { advDirty = true; });
    el.addEventListener('change', () => { advDirty = true; });
  }

  elAdvSave.addEventListener('click', async () => {
    const patch = {
      model: String(elModel.value || '').trim() || 'gemini-decision-1',
      timeoutMs: Math.round(Number(elTimeoutMs.value) || 5000),
      recentLimit: Math.round(Number(elRecentLimit.value) || 8),
      unreadLimit: Math.round(Number(elUnreadLimit.value) || 10),
      proxy: String(elProxy.value || '').trim(),
      endpoint: String(elEndpoint.value || '').trim(),
      customInstructions: String(elCustomInst.value || '').trim(),
      gateDirect: elGateDirect.checked
    };
    const newKey = String(elApiKey.value || '').trim();
    if (newKey) patch.apiKey = newKey;
    elAdvSave.disabled = true;
    await saveDecisionGatePatch(patch, '✅ 高级参数已保存并立即生效');
    elAdvSave.disabled = false;
  });

  elClearKey.addEventListener('click', async () => {
    elClearKey.disabled = true;
    await saveDecisionGatePatch({ clearApiKey: true }, '✅ 已清除 config.json 中的 API Key');
    elClearKey.disabled = false;
  });

  await refresh({ forceFields: true });
  const timer = setInterval(() => {
    if (document.hidden) return;
    refresh();
  }, 30000);

  return () => {
    clearInterval(timer);
    clearTimeout(msgTimer);
  };
}
