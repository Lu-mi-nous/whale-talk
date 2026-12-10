// 16 卡「按日审阅」交互式日历选择器：
// - 有用量记录的日期可点击（底部附微圆点，悬停提示当日用量）；
// - 无记录的日期呈灰色禁用状态且不可点击；
// - 支持跨月翻阅、一键切回「总计（全时段）」或「今日 / 最近有记录日」。

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const CAL_ICON_SVG = `<svg class="tk-cal-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <rect x="2" y="3.2" width="12" height="10.8" rx="2"/>
  <path d="M5.2 1.8v2.6M10.8 1.8v2.6M2 6.8h12"/>
</svg>`;

const CHEV_SVG = `<svg class="tk-cal-chev" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5"/></svg>`;

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

function parseYmd(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function fmtYmd(y, m, d) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function ymIndex(y, m) {
  return y * 12 + (m - 1);
}

export function createTokenDayCalendar(hostEl, { onSelect } = {}) {
  if (!hostEl) {
    return { update: () => {}, close: () => {} };
  }

  hostEl.classList.add('tk-cal-host');
  hostEl.innerHTML = `
    <button type="button" class="tk-cal-trigger" aria-haspopup="dialog" aria-expanded="false">
      ${CAL_ICON_SVG}
      <span class="tk-cal-label">总计（全时段）</span>
      ${CHEV_SVG}
    </button>
    <div class="tk-cal-pop" role="dialog" aria-label="按日审阅日历"></div>
  `;

  const triggerBtn = hostEl.querySelector('.tk-cal-trigger');
  const labelEl = hostEl.querySelector('.tk-cal-label');
  const popEl = hostEl.querySelector('.tk-cal-pop');

  let isOpen = false;
  let value = 'all';
  let today = '';
  let availableList = [];
  let availableSet = new Set();
  let daysMap = new Map();
  let tkNumFn = (n) => String(n);
  let viewYear = new Date().getFullYear();
  let viewMonth = new Date().getMonth() + 1;
  let monthPinned = false;

  function syncMonthToSelection() {
    const anchor = parseYmd(value !== 'all' ? value : '')
      || parseYmd(today)
      || parseYmd(availableList[0]);
    if (anchor) {
      viewYear = anchor.y;
      viewMonth = anchor.m;
    }
  }

  function updateTriggerLabel() {
    if (!labelEl) return;
    if (!value || value === 'all') {
      labelEl.textContent = '总计（全时段）';
    } else if (today && value === today) {
      labelEl.textContent = `${value}（今日）`;
    } else {
      labelEl.textContent = value;
    }
    triggerBtn?.classList.toggle('has-day', Boolean(value && value !== 'all'));
  }

  function monthBounds() {
    if (!availableList.length) return { minIdx: -Infinity, maxIdx: Infinity };
    let minIdx = Infinity;
    let maxIdx = -Infinity;
    for (const ymd of availableList) {
      const p = parseYmd(ymd);
      if (!p) continue;
      const idx = ymIndex(p.y, p.m);
      if (idx < minIdx) minIdx = idx;
      if (idx > maxIdx) maxIdx = idx;
    }
    const tp = parseYmd(today);
    if (tp) {
      const tIdx = ymIndex(tp.y, tp.m);
      if (tIdx > maxIdx) maxIdx = tIdx;
    }
    return { minIdx, maxIdx };
  }

  function renderPopover() {
    if (!popEl) return;
    const { minIdx, maxIdx } = monthBounds();
    const curIdx = ymIndex(viewYear, viewMonth);
    const canPrev = curIdx > minIdx;
    const canNext = curIdx < maxIdx;

    // 当月第一天是星期几（转换为周一=0 … 周日=6）
    const firstDow = (new Date(viewYear, viewMonth - 1, 1).getDay() + 6) % 7;
    const daysInMonth = new Date(viewYear, viewMonth, 0).getDate();
    const prevMonthDays = new Date(viewYear, viewMonth - 1, 0).getDate();

    let monthRecorded = 0;
    const cells = [];

    for (let i = firstDow - 1; i >= 0; i--) {
      cells.push(`<span class="tk-cal-day outside" aria-hidden="true">${prevMonthDays - i}</span>`);
    }

    for (let d = 1; d <= daysInMonth; d++) {
      const ymd = fmtYmd(viewYear, viewMonth, d);
      const hasData = availableSet.has(ymd);
      if (hasData) monthRecorded++;
      const isSelected = value === ymd;
      const isToday = today === ymd;
      if (hasData) {
        const info = daysMap.get(ymd);
        const tipParts = [ymd + (isToday ? '（今日）' : '')];
        if (info) {
          const totalTok = Number(info.totalTokens) || ((Number(info.input) || 0) + (Number(info.cacheRead) || 0) + (Number(info.output) || 0));
          tipParts.push(`${tkNumFn(totalTok)} tokens`);
          if (info.officialApiCost?.label) tipParts.push(info.officialApiCost.label);
        }
        cells.push(
          `<button type="button" class="tk-cal-day has-data${isSelected ? ' selected' : ''}${isToday ? ' today' : ''}" data-cal-day="${esc(ymd)}" title="${esc(tipParts.join(' · '))}">`
          + `<span>${d}</span><i class="tk-cal-dot" aria-hidden="true"></i></button>`
        );
      } else {
        cells.push(
          `<button type="button" class="tk-cal-day no-data${isToday ? ' today' : ''}" disabled aria-disabled="true" tabindex="-1" title="${esc(ymd)} 无调用记录">`
          + `<span>${d}</span></button>`
        );
      }
    }

    const totalSlots = cells.length <= 35 ? 35 : 42;
    const trailing = totalSlots - cells.length;
    for (let d = 1; d <= trailing; d++) {
      cells.push(`<span class="tk-cal-day outside" aria-hidden="true">${d}</span>`);
    }

    const latestDay = availableSet.has(today) ? today : (availableList[0] || '');
    const latestLabel = latestDay && latestDay === today ? '今日' : '最近有记录';

    popEl.innerHTML = `
      <div class="tk-cal-hd">
        <button type="button" class="tk-cal-nav" data-cal-step="-1" aria-label="上个月"${canPrev ? '' : ' disabled'}>‹</button>
        <div class="tk-cal-ym">
          <b>${viewYear}年 ${viewMonth}月</b>
          <span>${monthRecorded ? `本月 ${monthRecorded} 天有记录` : '本月无记录'}</span>
        </div>
        <button type="button" class="tk-cal-nav" data-cal-step="1" aria-label="下个月"${canNext ? '' : ' disabled'}>›</button>
      </div>
      <div class="tk-cal-wk">${WEEKDAYS.map((w) => `<span>${w}</span>`).join('')}</div>
      <div class="tk-cal-grid">${cells.join('')}</div>
      <div class="tk-cal-foot">
        <button type="button" class="tk-cal-act${value === 'all' ? ' active' : ''}" data-cal-day="all">总计（全时段）</button>
        ${latestDay ? `<button type="button" class="tk-cal-act" data-cal-day="${esc(latestDay)}">${esc(latestLabel)}</button>` : ''}
      </div>
    `;
  }

  function positionPopover() {
    if (!popEl || !triggerBtn) return;
    popEl.classList.remove('align-right');
    const popRect = popEl.getBoundingClientRect();
    if (popRect.right > window.innerWidth - 12) {
      popEl.classList.add('align-right');
    }
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    monthPinned = false;
    syncMonthToSelection();
    renderPopover();
    hostEl.classList.add('open');
    triggerBtn?.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(positionPopover);
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    monthPinned = false;
    hostEl.classList.remove('open');
    triggerBtn?.setAttribute('aria-expanded', 'false');
  }

  triggerBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isOpen) close();
    else open();
  });

  popEl?.addEventListener('click', (e) => {
    e.stopPropagation();
    const stepBtn = e.target?.closest?.('[data-cal-step]');
    if (stepBtn && !stepBtn.disabled) {
      const step = Number(stepBtn.getAttribute('data-cal-step')) || 0;
      const d = new Date(viewYear, viewMonth - 1 + step, 1);
      viewYear = d.getFullYear();
      viewMonth = d.getMonth() + 1;
      monthPinned = true;
      renderPopover();
      return;
    }
    const dayBtn = e.target?.closest?.('[data-cal-day]');
    if (dayBtn && !dayBtn.disabled) {
      const picked = String(dayBtn.getAttribute('data-cal-day') || 'all');
      if (picked !== 'all' && !availableSet.has(picked)) return;
      value = picked;
      updateTriggerLabel();
      close();
      if (typeof onSelect === 'function') onSelect(picked);
    }
  });

  document.addEventListener('click', (e) => {
    if (!isOpen) return;
    if (!hostEl.contains(e.target)) close();
  });

  document.addEventListener('keydown', (e) => {
    if (isOpen && e.key === 'Escape') {
      close();
      triggerBtn?.focus();
    }
  });

  function update({
    value: nextValue = 'all',
    today: nextToday = '',
    availableDays = [],
    days = [],
    tkNum = (n) => String(n)
  } = {}) {
    value = String(nextValue || 'all');
    today = String(nextToday || '');
    tkNumFn = typeof tkNum === 'function' ? tkNum : (n) => String(n);
    daysMap = new Map();
    for (const row of Array.isArray(days) ? days : []) {
      if (row && row.date) daysMap.set(String(row.date), row);
    }
    const mergedList = Array.isArray(availableDays) && availableDays.length
      ? availableDays.map((d) => String(d || '')).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      : [...daysMap.keys()];
    availableList = [...new Set(mergedList)].sort().reverse();
    availableSet = new Set(availableList);
    updateTriggerLabel();
    if (!monthPinned) syncMonthToSelection();
    if (isOpen) renderPopover();
  }

  return { update, open, close };
}
