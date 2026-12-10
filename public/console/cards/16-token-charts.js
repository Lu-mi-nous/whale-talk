// 16 卡顶端精致交互式 SVG 报表图（Token 堆叠趋势 + 命中率折线 / Qoder 积分面积柱状图）。
// 零外部依赖、纯内联 SVG + 浮层 Tooltip，兼容浅色/深色主题与 CSP default-src 'self'。

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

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

/** 仅顶部微圆角、底部平齐贴合基线的柱体路径（避免底部圆角悬空或过大圆角把顶部薄层夹窄）。 */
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

/** 单调平滑三次贝塞尔路径（不越界、不产生虚假过冲）。 */
function smoothLinePath(pts, minY, maxY) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  const clampY = (y) => Math.max(minY, Math.min(maxY, y));
  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const tension = 0.22;
    const cp1x = p1.x + (p2.x - p0.x) * tension;
    const cp1y = clampY(p1.y + (p2.y - p0.y) * tension);
    const cp2x = p2.x - (p3.x - p1.x) * tension;
    const cp2y = clampY(p2.y - (p3.y - p1.y) * tension);
    d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return d;
}

function deltaBadgeHtml(curr, prev) {
  if (!(prev > 0) || !(curr >= 0)) return '';
  const pct = ((curr - prev) / prev) * 100;
  const sign = pct > 0 ? '+' : '';
  const cls = pct > 5 ? 'up' : pct < -5 ? 'down' : 'flat';
  return `<span class="tk-tip-delta ${cls}">较前日 ${sign}${pct.toFixed(1)}%</span>`;
}

function rangeSwitcherHtml(activeRange, availableCount) {
  const opts = [7, 14, 30];
  return `<div class="tk-range-group" role="group" aria-label="图表时间范围">${opts.map((n) => {
    const active = Number(activeRange) === n;
    const disabled = n > 7 && availableCount < 2;
    return `<button type="button" class="tk-range-btn${active ? ' active' : ''}" data-tk-range="${n}"${disabled ? ' disabled' : ''}>${n}天</button>`;
  }).join('')}</div>`;
}

function bindInteractiveChart(rootEl, { tooltipHtmlFor, onSelectDay, onChangeRange }) {
  const stage = rootEl.querySelector('.tk-chart-stage');
  const tip = rootEl.querySelector('.tk-tooltip');
  if (stage && tip) {
    let activeIdx = -1;
    const clearHover = () => {
      if (activeIdx >= 0) {
        stage.querySelector(`.tk-col-bg[data-idx="${activeIdx}"]`)?.classList.remove('active');
        activeIdx = -1;
      }
      tip.classList.remove('show');
    };
    const showFor = (hitEl, clientX, clientY) => {
      const idx = Number(hitEl.getAttribute('data-idx'));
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
      let left = clientX - rect.left + 14;
      if (left + tipW > rect.width - 8) left = clientX - rect.left - tipW - 14;
      left = Math.max(8, Math.min(rect.width - tipW - 8, left));
      let top = clientY - rect.top - tipH * 0.45;
      top = Math.max(6, Math.min(rect.height - tipH - 6, top));
      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(top)}px`;
    };
    stage.addEventListener('mousemove', (e) => {
      const hit = e.target?.closest?.('.tk-hit');
      if (!hit) { clearHover(); return; }
      showFor(hit, e.clientX, e.clientY);
    });
    stage.addEventListener('mouseleave', clearHover);
    stage.addEventListener('click', (e) => {
      const hit = e.target?.closest?.('.tk-hit');
      const date = hit?.getAttribute('data-date');
      if (date && typeof onSelectDay === 'function') onSelectDay(date);
    });
  }
  rootEl.querySelectorAll('[data-tk-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const n = Number(btn.getAttribute('data-tk-range'));
      if (Number.isFinite(n) && typeof onChangeRange === 'function') onChangeRange(n);
    });
  });
}

/**
 * 渲染顶端 Token 用量交互式 SVG 报表图（堆叠渐变柱 + 缓存命中率平滑折线 + 日均参考线 + 浮层详情）。
 */
export function renderTokenUsageChart(container, {
  days = [],
  today = '',
  selectedDay = 'all',
  rangeDays = 14,
  availableDaysCount = 0,
  tkNum,
  tkFull,
  onSelectDay,
  onChangeRange
} = {}) {
  if (!container) return;
  if (!Array.isArray(days) || !days.length) {
    container.innerHTML = '';
    return;
  }

  const rows = days.map((d) => {
    const inp = Number(d.input) || 0;
    const cache = Number(d.cacheRead) || 0;
    const out = Number(d.output) || 0;
    const total = Number(d.totalTokens) || (inp + cache + out);
    const totalIn = inp + cache;
    const hitRate = totalIn > 0 ? Math.round((cache / totalIn) * 1000) / 10 : 0;
    const officialCostLabel = String(d?.officialApiCost?.label || '');
    return { date: String(d.date || ''), inp, cache, out, total, totalIn, hitRate, calls: Number(d.calls) || 0, officialCostLabel };
  });

  const sumTotal = rows.reduce((s, r) => s + r.total, 0);
  const sumIn = rows.reduce((s, r) => s + r.totalIn, 0);
  const sumCache = rows.reduce((s, r) => s + r.cache, 0);
  const activeRows = rows.filter((r) => r.total > 0);
  const avgVal = activeRows.length ? sumTotal / activeRows.length : 0;
  const winHit = sumIn > 0 ? Math.round((sumCache / sumIn) * 1000) / 10 : 0;
  const peakRow = rows.reduce((a, b) => (b.total > (a?.total ?? -1) ? b : a), null);
  const rawMax = Math.max(1, peakRow?.total || 0);
  const yMax = niceCeiling(rawMax, 4);

  const W = 820;
  const H = 236;
  const padL = 58;
  const padR = 44;
  const padT = 34;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = rows.length;
  const slotW = plotW / n;
  const barW = Math.max(8, Math.min(34, slotW * (n > 18 ? 0.62 : 0.56)));
  const yOf = (v) => padT + plotH - (Math.max(0, v) / yMax) * plotH;
  const yRate = (pct) => padT + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;
  const dense = n > 16;
  const labelEvery = n > 22 ? 3 : n > 14 ? 2 : 1;

  // 水平网格线 + 左 Y 轴（Token）+ 右 Y 轴（命中率 %）
  const gridTicks = [0, 0.25, 0.5, 0.75, 1];
  const gridSvg = gridTicks.map((t, idx) => {
    const y = (padT + plotH * (1 - t)).toFixed(1);
    const leftVal = t === 0 ? '0' : tkNum(yMax * t);
    const rightVal = `${Math.round(t * 100)}%`;
    const cls = idx === 0 ? 'tk-axis-base' : 'tk-grid-line';
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="${cls}"/>`
      + `<text x="${padL - 8}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="end" class="tk-axis-txt">${esc(leftVal)}</text>`
      + (idx === 0 || idx === 2 || idx === 4
        ? `<text x="${W - padR + 7}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="start" class="tk-axis-txt rate">${rightVal}</text>`
        : '');
  }).join('');

  // 日均参考线
  const avgY = yOf(avgVal);
  const avgSvg = avgVal > 0
    ? `<line x1="${padL}" y1="${avgY.toFixed(1)}" x2="${W - padR}" y2="${avgY.toFixed(1)}" class="tk-avg-line"/>`
      + `<g transform="translate(${(W - padR - 4).toFixed(1)},${Math.max(padT + 10, avgY - 5).toFixed(1)})">`
      + `<rect x="-66" y="-11" width="66" height="15" rx="7.5" class="tk-avg-pill"/>`
      + `<text x="-33" y="0" text-anchor="middle" class="tk-avg-txt">日均 ${esc(tkNum(avgVal))}</text></g>`
    : '';

  const clipDefs = [];
  const barsSvg = [];
  const ratePts = [];
  const xLabelsSvg = [];
  const hitSvg = [];

  rows.forEach((r, i) => {
    const cx = padL + slotW * (i + 0.5);
    const bx = cx - barW / 2;
    const isPeak = r.total > 0 && peakRow && r.date === peakRow.date;
    const isToday = r.date === today;
    const isSelected = selectedDay !== 'all' && r.date === selectedDay;
    const totalH = r.total > 0 ? Math.max(4, (r.total / yMax) * plotH) : 0;
    const topY = padT + plotH - totalH;

    // 悬停背景列 & 选中高亮列
    barsSvg.push(
      `<rect x="${(padL + slotW * i + 1).toFixed(1)}" y="${padT}" width="${Math.max(4, slotW - 2).toFixed(1)}" height="${plotH}" rx="6" class="tk-col-bg${isSelected ? ' selected' : ''}" data-idx="${i}"/>`
    );

    if (r.total <= 0) {
      barsSvg.push(`<rect x="${bx.toFixed(1)}" y="${(padT + plotH - 3).toFixed(1)}" width="${barW.toFixed(1)}" height="3" rx="1.5" class="tk-bar-zero"/>`);
    } else {
      const clipId = `tk-uclip-${i}`;
      // 恢复柔和顶圆角（rx=6），底部严格平齐贴合 0 基线；堆叠顺序自下而上：未缓存 → 缓存读 → 输出，
      // 让每天的「未缓存输入」都严格对齐 0 基线，一眼对比每日真实未缓存降幅。
      const rad = Math.min(6, barW / 2.6, totalH / 2);
      clipDefs.push(`<clipPath id="${clipId}"><path d="${topRoundedBarPath(bx, topY, barW, totalH, rad)}"/></clipPath>`);

      const baseY = padT + plotH;
      const inpH = (r.inp / r.total) * totalH;
      const cacheH = (r.cache / r.total) * totalH;
      const outH = Math.max(0, totalH - inpH - cacheH);
      const yInp = baseY - inpH;
      const yCache = yInp - cacheH;
      const yOut = topY;

      barsSvg.push(`<g clip-path="url(#${clipId})">`
        + (inpH > 0.2 ? `<rect x="${bx.toFixed(1)}" y="${yInp.toFixed(1)}" width="${barW.toFixed(1)}" height="${(baseY - yInp).toFixed(1)}" fill="url(#tkGradMiss)"/>` : '')
        + (cacheH > 0.2 ? `<rect x="${bx.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${(yInp - yCache + 0.5).toFixed(1)}" fill="url(#tkGradCache)"/>` : '')
        + (outH > 0.2 ? `<rect x="${bx.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${(yCache - yOut + 0.5).toFixed(1)}" fill="url(#tkGradOut)"/>` : '')
        + `</g>`);

      if (isPeak) {
        barsSvg.push(`<circle cx="${cx.toFixed(1)}" cy="${Math.max(8, topY - 19).toFixed(1)}" r="2.8" fill="#d97706"/>`);
      }
      if (!dense || isPeak || isToday || isSelected) {
        barsSvg.push(`<text x="${cx.toFixed(1)}" y="${Math.max(18, topY - 6).toFixed(1)}" text-anchor="middle" class="tk-bar-top${isPeak ? ' peak' : ''}">${esc(tkNum(r.total))}</text>`);
      }
      if (r.totalIn > 0) {
        ratePts.push({ x: cx, y: yRate(r.hitRate), rate: r.hitRate, isToday });
      }
    }

    const showDate = (i % labelEvery === 0) || isToday || isPeak || i === n - 1;
    if (showDate) {
      if (isToday) {
        xLabelsSvg.push(`<rect x="${(cx - 19).toFixed(1)}" y="${(padT + plotH + 6).toFixed(1)}" width="38" height="17" rx="8.5" class="tk-today-pill"/>`);
      }
      xLabelsSvg.push(
        `<text x="${cx.toFixed(1)}" y="${(padT + plotH + 18).toFixed(1)}" text-anchor="middle" class="tk-x-txt${isToday ? ' today' : isSelected ? ' selected' : ''}">${esc(r.date.slice(5))}</text>`
      );
    }

    hitSvg.push(
      `<rect x="${(padL + slotW * i).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH + padB}" fill="transparent" class="tk-hit" data-idx="${i}" data-date="${esc(r.date)}"/>`
    );
  });

  // 缓存命中率折线
  const rateLineSvg = ratePts.length >= 2
    ? `<path d="${smoothLinePath(ratePts, padT + 4, padT + plotH - 4)}" fill="none" class="tk-rate-line"/>`
      + ratePts.map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.isToday ? 3.5 : 2.6}" class="tk-rate-dot"/>`).join('')
    : '';

  container.innerHTML = `<div class="tk-chart-box">
    <div class="tk-chart-hd">
      <div class="tk-chart-title-wrap">
        <span class="tk-chart-title">Token 用量趋势报表</span>
        <span class="tk-chart-sub">点击柱子可切换下方「按日审阅」</span>
      </div>
      <div class="tk-chart-controls">
        <span class="tk-chart-legend">
          <span><i style="background:#e5921a"></i>未缓存</span>
          <span><i style="background:#3b8299"></i>缓存读</span>
          <span><i style="background:#4f9d69"></i>输出</span>
          <span><i class="line" style="background:#6366f1"></i>命中率</span>
        </span>
        ${rangeSwitcherHtml(rangeDays, availableDaysCount)}
      </div>
    </div>
    <div class="tk-chart-kpis">
      <span class="tk-kpi-chip">近 ${n} 天合计 <b>${esc(tkNum(sumTotal))}</b></span>
      <span class="tk-kpi-chip">日均 <b>${esc(tkNum(avgVal))}</b></span>
      <span class="tk-kpi-chip">峰值 <b>${peakRow && peakRow.total > 0 ? `${esc(tkNum(peakRow.total))}（${esc(peakRow.date.slice(5))}）` : '—'}</b></span>
      <span class="tk-kpi-chip">窗口命中率 <b>${esc(String(winHit))}%</b></span>
    </div>
    <div class="tk-chart-stage">
      <svg class="tk-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Token 用量趋势报表图">
        <defs>
          <linearGradient id="tkGradCache" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stop-color="#275c70"/>
            <stop offset="100%" stop-color="#5398b0"/>
          </linearGradient>
          <linearGradient id="tkGradMiss" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stop-color="#c97a16"/>
            <stop offset="100%" stop-color="#f3b247"/>
          </linearGradient>
          <linearGradient id="tkGradOut" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stop-color="#3c8254"/>
            <stop offset="100%" stop-color="#76c48a"/>
          </linearGradient>
          ${clipDefs.join('')}
        </defs>
        ${gridSvg}
        ${barsSvg.join('')}
        ${avgSvg}
        ${rateLineSvg}
        ${xLabelsSvg.join('')}
        ${hitSvg.join('')}
      </svg>
      <div class="tk-tooltip" aria-hidden="true"></div>
    </div>
  </div>`;

  bindInteractiveChart(container, {
    onSelectDay,
    onChangeRange,
    tooltipHtmlFor: (idx) => {
      const r = rows[idx];
      if (!r) return '';
      const prev = idx > 0 ? rows[idx - 1].total : 0;
      const costRow = r.officialCostLabel
        ? `<div class="tk-tip-row"><span><i style="background:#d97706"></i>官方 API 折算</span><b>${esc(r.officialCostLabel)}</b></div>`
        : '';
      return `<div class="tk-tip-head"><b>${esc(r.date)}${r.date === today ? '（今日）' : ''}</b>${deltaBadgeHtml(r.total, prev)}</div>
        <div class="tk-tip-big">${esc(tkNum(r.total))} <small>tokens · ${esc(tkFull(r.calls))} 次调用</small></div>
        <div class="tk-tip-row"><span><i style="background:#3b8299"></i>缓存读</span><b>${esc(tkNum(r.cache))}</b></div>
        <div class="tk-tip-row"><span><i style="background:#e5921a"></i>未缓存输入</span><b>${esc(tkNum(r.inp))}</b></div>
        <div class="tk-tip-row"><span><i style="background:#4f9d69"></i>输出</span><b>${esc(tkNum(r.out))}</b></div>
        <div class="tk-tip-row sep"><span><i style="background:#6366f1"></i>缓存命中率</span><b>${esc(String(r.hitRate))}%</b></div>
        ${costRow}`;
    }
  });
}

/**
 * 渲染顶端 Qoder 积分消耗交互式 SVG 报表图（渐变面积折线 + 精致圆角柱 / 官方双柱对照 + 浮层详情）。
 */
export function renderQoderCreditsChart(container, {
  days = [],
  byDay = {},
  today = '',
  selectedDay = 'all',
  rangeDays = 14,
  availableDaysCount = 0,
  officialConnected = false,
  fittedRates = false,
  tkCredit,
  tkUsd,
  onSelectDay,
  onChangeRange
} = {}) {
  if (!container) return;
  if (!Array.isArray(days) || !days.length) {
    container.innerHTML = '';
    return;
  }

  const rows = days.map((d) => {
    const date = String(d.date || '');
    const qd = byDay?.[date] || {};
    const est = Number(qd.credits) || 0;
    const off = qd.officialCredits != null ? (Number(qd.officialCredits) || 0) : null;
    const usd = Number(qd.usd) || 0;
    const primary = off != null && off > 0 ? off : est;
    return { date, est, off, usd, primary };
  });

  const sumEst = rows.reduce((s, r) => s + r.est, 0);
  const sumUsd = rows.reduce((s, r) => s + r.usd, 0);
  const sumOff = rows.reduce((s, r) => s + (r.off || 0), 0);
  const activeRows = rows.filter((r) => r.primary > 0);
  const avgVal = activeRows.length ? activeRows.reduce((s, r) => s + r.primary, 0) / activeRows.length : 0;
  const peakRow = rows.reduce((a, b) => (Math.max(b.est, b.off || 0) > (a ? Math.max(a.est, a.off || 0) : -1) ? b : a), null);
  const rawMax = Math.max(1, peakRow ? Math.max(peakRow.est, peakRow.off || 0) : 0);
  const yMax = niceCeiling(rawMax, 4);

  const W = 820;
  const H = 228;
  const padL = 54;
  const padR = 18;
  const padT = 34;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = rows.length;
  const slotW = plotW / n;
  const barW = Math.max(8, Math.min(32, slotW * (n > 18 ? 0.6 : 0.52)));
  const yOf = (v) => padT + plotH - (Math.max(0, v) / yMax) * plotH;
  const dense = n > 16;
  const labelEvery = n > 22 ? 3 : n > 14 ? 2 : 1;

  const gridTicks = [0, 0.25, 0.5, 0.75, 1];
  const gridSvg = gridTicks.map((t, idx) => {
    const y = (padT + plotH * (1 - t)).toFixed(1);
    const label = t === 0 ? '0' : tkCredit(yMax * t);
    const cls = idx === 0 ? 'tk-axis-base' : 'tk-grid-line';
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="${cls}"/>`
      + `<text x="${padL - 8}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="end" class="tk-axis-txt">${esc(label)}</text>`;
  }).join('');

  const avgY = yOf(avgVal);
  const avgSvg = avgVal > 0
    ? `<line x1="${padL}" y1="${avgY.toFixed(1)}" x2="${W - padR}" y2="${avgY.toFixed(1)}" class="tk-avg-line"/>`
      + `<g transform="translate(${(W - padR - 4).toFixed(1)},${Math.max(padT + 10, avgY - 5).toFixed(1)})">`
      + `<rect x="-64" y="-11" width="64" height="15" rx="7.5" class="tk-avg-pill"/>`
      + `<text x="-32" y="0" text-anchor="middle" class="tk-avg-txt">日均 ${esc(tkCredit(avgVal))}</text></g>`
    : '';

  const barsSvg = [];
  const linePts = [];
  const xLabelsSvg = [];
  const hitSvg = [];

  rows.forEach((r, i) => {
    const cx = padL + slotW * (i + 0.5);
    const topVal = Math.max(r.est, r.off || 0);
    const isPeak = topVal > 0 && peakRow && r.date === peakRow.date;
    const isToday = r.date === today;
    const isSelected = selectedDay !== 'all' && r.date === selectedDay;

    barsSvg.push(
      `<rect x="${(padL + slotW * i + 1).toFixed(1)}" y="${padT}" width="${Math.max(4, slotW - 2).toFixed(1)}" height="${plotH}" rx="6" class="tk-col-bg${isSelected ? ' selected' : ''}" data-idx="${i}"/>`
    );

    if (topVal <= 0) {
      barsSvg.push(`<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + plotH - 3).toFixed(1)}" width="${barW.toFixed(1)}" height="3" rx="1.5" class="tk-bar-zero"/>`);
      linePts.push({ x: cx, y: padT + plotH, val: 0, isPeak, isToday });
    } else if (officialConnected) {
      const gap = 3;
      const subW = Math.max(4, (barW - gap) / 2);
      const x1 = cx - subW - gap / 2;
      const x2 = cx + gap / 2;
      const hEst = r.est > 0 ? Math.max(4, (r.est / yMax) * plotH) : 3;
      const hOff = (r.off || 0) > 0 ? Math.max(4, ((r.off || 0) / yMax) * plotH) : 3;
      const yEst = padT + plotH - hEst;
      const yOff = padT + plotH - hOff;
      barsSvg.push(
        `<path d="${topRoundedBarPath(x1, yEst, subW, hEst, Math.min(3, subW / 2))}" fill="url(#tkGradCredEst)"/>`
        + `<path d="${topRoundedBarPath(x2, yOff, subW, hOff, Math.min(3, subW / 2))}" fill="url(#tkGradCredOff)"/>`
      );
      const topY = Math.min(yEst, yOff);
      if (!dense || isPeak || isToday || isSelected) {
        barsSvg.push(`<text x="${cx.toFixed(1)}" y="${Math.max(18, topY - 6).toFixed(1)}" text-anchor="middle" class="tk-bar-top${isPeak ? ' peak' : ''}">${esc(tkCredit(r.primary))}</text>`);
      }
      linePts.push({ x: cx, y: yOf(r.primary), val: r.primary, isPeak, isToday });
    } else {
      const hEst = Math.max(4, (r.est / yMax) * plotH);
      const yEst = padT + plotH - hEst;
      const bx = cx - barW / 2;
      barsSvg.push(
        `<path d="${topRoundedBarPath(bx, yEst, barW, hEst, Math.min(6, barW / 2.6, hEst / 2))}" fill="url(#tkGradCredEst)"/>`
      );
      if (isPeak) {
        barsSvg.push(`<circle cx="${cx.toFixed(1)}" cy="${Math.max(8, yEst - 19).toFixed(1)}" r="2.8" fill="#d97706"/>`);
      }
      if (!dense || isPeak || isToday || isSelected) {
        barsSvg.push(`<text x="${cx.toFixed(1)}" y="${Math.max(18, yEst - 6).toFixed(1)}" text-anchor="middle" class="tk-bar-top${isPeak ? ' peak' : ''}">${esc(tkCredit(r.est))}</text>`);
      }
      linePts.push({ x: cx, y: yEst, val: r.est, isPeak, isToday });
    }

    const showDate = (i % labelEvery === 0) || isToday || isPeak || i === n - 1;
    if (showDate) {
      if (isToday) {
        xLabelsSvg.push(`<rect x="${(cx - 19).toFixed(1)}" y="${(padT + plotH + 6).toFixed(1)}" width="38" height="17" rx="8.5" class="tk-today-pill"/>`);
      }
      xLabelsSvg.push(
        `<text x="${cx.toFixed(1)}" y="${(padT + plotH + 18).toFixed(1)}" text-anchor="middle" class="tk-x-txt${isToday ? ' today' : isSelected ? ' selected' : ''}">${esc(r.date.slice(5))}</text>`
      );
    }

    hitSvg.push(
      `<rect x="${(padL + slotW * i).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH + padB}" fill="transparent" class="tk-hit" data-idx="${i}" data-date="${esc(r.date)}"/>`
    );
  });

  // 柔和面积 + 趋势折线（非双柱模式更清爽）
  let areaTrendSvg = '';
  if (!officialConnected && linePts.length >= 2) {
    const curve = smoothLinePath(linePts, padT + 4, padT + plotH);
    const first = linePts[0];
    const last = linePts[linePts.length - 1];
    const baseY = (padT + plotH).toFixed(1);
    const areaD = `${curve} L${last.x.toFixed(1)},${baseY} L${first.x.toFixed(1)},${baseY} Z`;
    areaTrendSvg = `<path d="${areaD}" fill="url(#tkGradCredArea)"/>`
      + `<path d="${curve}" fill="none" class="tk-cred-line"/>`
      + linePts.filter((p) => p.val > 0).map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.isPeak || p.isToday ? 3.6 : 2.5}" class="tk-cred-dot${p.isPeak ? ' peak' : ''}"/>`).join('');
  }

  container.innerHTML = `<div class="tk-chart-box">
    <div class="tk-chart-hd">
      <div class="tk-chart-title-wrap">
        <span class="tk-chart-title">Qoder 积分消耗趋势报表</span>
        <span class="tk-chart-sub">${officialConnected ? '估算与官方逐日实扣对照' : (fittedRates ? '按近期网关计费样本估算' : '按模型参考单价折算 · 不含非 Qoder 渠道')}</span>
      </div>
      <div class="tk-chart-controls">
        <span class="tk-chart-legend">
          <span><i style="background:#3b82f6"></i>估算积分</span>
          ${officialConnected ? '<span><i style="background:#16a34a"></i>官方实扣</span>' : '<span><i class="line" style="background:#2563eb"></i>趋势线</span>'}
        </span>
        ${rangeSwitcherHtml(rangeDays, availableDaysCount)}
      </div>
    </div>
    <div class="tk-chart-kpis">
      <span class="tk-kpi-chip">近 ${n} 天估算 <b>${esc(tkCredit(sumEst))} 积分</b>（${esc(tkUsd(sumUsd))}）</span>
      ${officialConnected ? `<span class="tk-kpi-chip">官方窗口实扣 <b>${esc(tkCredit(sumOff))} 积分</b></span>` : ''}
      <span class="tk-kpi-chip">日均 <b>${esc(tkCredit(avgVal))} 积分</b></span>
      <span class="tk-kpi-chip">峰值 <b>${peakRow && Math.max(peakRow.est, peakRow.off || 0) > 0 ? `${esc(tkCredit(Math.max(peakRow.est, peakRow.off || 0)))}（${esc(peakRow.date.slice(5))}）` : '—'}</b></span>
    </div>
    <div class="tk-chart-stage">
      <svg class="tk-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Qoder 积分消耗趋势报表图">
        <defs>
          <linearGradient id="tkGradCredEst" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stop-color="#1d4ed8" stop-opacity="0.82"/>
            <stop offset="100%" stop-color="#60a5fa" stop-opacity="0.95"/>
          </linearGradient>
          <linearGradient id="tkGradCredOff" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stop-color="#15803d" stop-opacity="0.85"/>
            <stop offset="100%" stop-color="#4ade80" stop-opacity="0.95"/>
          </linearGradient>
          <linearGradient id="tkGradCredArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.18"/>
            <stop offset="100%" stop-color="#3b82f6" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        ${gridSvg}
        ${areaTrendSvg}
        ${barsSvg.join('')}
        ${avgSvg}
        ${xLabelsSvg.join('')}
        ${hitSvg.join('')}
      </svg>
      <div class="tk-tooltip" aria-hidden="true"></div>
    </div>
  </div>`;

  bindInteractiveChart(container, {
    onSelectDay,
    onChangeRange,
    tooltipHtmlFor: (idx) => {
      const r = rows[idx];
      if (!r) return '';
      const prev = idx > 0 ? rows[idx - 1].primary : 0;
      const diffRow = r.off != null
        ? `<div class="tk-tip-row"><span><i style="background:#16a34a"></i>官方实扣</span><b>${esc(tkCredit(r.off))} 积分</b></div>`
        : '';
      return `<div class="tk-tip-head"><b>${esc(r.date)}${r.date === today ? '（今日）' : ''}</b>${deltaBadgeHtml(r.primary, prev)}</div>
        <div class="tk-tip-big">${esc(tkCredit(r.est))} <small>估算积分 · ${esc(tkUsd(r.usd))}</small></div>
        ${diffRow}
        <div class="tk-tip-row sep"><span>等价美元</span><b>${esc(tkUsd(r.usd))}</b></div>`;
    }
  });
}
