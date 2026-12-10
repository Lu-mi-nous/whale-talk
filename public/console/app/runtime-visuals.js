// 摘要柔光 + 丝绸折射波浪背景（C6 runtime 拆分）。
// ── 卡片柔光：把鼠标位置写进 --mx/--my（CSS radial-gradient 使用）──
function attachCardGloss(container) {
  if (!container) return;
  let raf = 0;
  let pending = null;
  container.addEventListener('pointermove', (e) => {
    const card = e.target.closest?.('.summary-card, .plugin-manage-card');
    if (!card) return;
    pending = { card, x: e.clientX, y: e.clientY };
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const p = pending;
      pending = null;
      if (!p) return;
      const r = p.card.getBoundingClientRect();
      p.card.style.setProperty('--mx', `${Math.round(p.x - r.left)}px`);
      p.card.style.setProperty('--my', `${Math.round(p.y - r.top)}px`);
    });
  }, { passive: true });
}

function initSummaryGloss() {
  attachCardGloss(document.getElementById('summaryGrid'));
  attachCardGloss(document.getElementById('pluginSummaryGrid'));
  attachCardGloss(document.getElementById('pluginManageView'));
}

// ── 交互波浪背景：像一块被深海洋流拂动的折射丝绸 ──
function initWaveField() {
  const canvas = document.getElementById('waveCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  const R = 190;
  const R2 = R * R;
  let W = 0, H = 0, DPR = 1, raf = 0, cols = [];
  let lastNow = 0;
  let paused = false;
  const pointer = { x: -9999, y: -9999, tx: -9999, ty: -9999, vx: 0, vy: 0, active: false };

  function layout() {
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = Math.max(320, window.innerWidth);
    H = Math.max(240, window.innerHeight);
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);

    const stepX = Math.max(18, Math.min(26, Math.round(W / 72)));
    const stepY = Math.max(12, Math.round(H / 62));
    cols = [];
    for (let x = -stepX; x <= W + stepX; x += stepX) {
      const pts = [];
      for (let y = -stepY; y <= H + stepY; y += stepY) {
        pts.push({ y, u: 0, v: 0 });
      }
      cols.push({ base: x, pts });
    }
  }

  function foldAt(base, y, t) {
    return 14.0 * Math.sin(y * 0.0110 + t * 0.30 + base * 0.0120)
         + 7.0 * Math.sin(y * 0.0190 - t * 0.42 + base * 0.0200)
         + 3.0 * Math.sin(y * 0.0350 + t * 0.65 + base * 0.0080)
         + 2.0 * Math.sin(base * 0.0038 + t * 0.15);
  }

  function draw(tSec, animate, dt) {
    ctx.clearRect(0, 0, W, H);
    ctx.lineWidth = 1;
    ctx.lineCap = 'round';
    const isDark = document.documentElement.dataset.theme === 'dark';

    if (animate && pointer.active) {
      const prevX = pointer.x, prevY = pointer.y;
      pointer.x += (pointer.tx - pointer.x) * 0.22;
      pointer.y += (pointer.ty - pointer.y) * 0.22;
      if (dt > 0) {
        pointer.vx = (pointer.x - prevX) / dt;
        pointer.vy = (pointer.y - prevY) / dt;
      }
    }

    for (const col of cols) {
      const pts = col.pts;
      const n = pts.length;
      const base = col.base;

      const band = 0.5 + 0.5 * Math.sin(base * 0.0052 + tSec * 0.22);
      const hue = (isDark ? 202 : 210) + Math.sin(base * 0.0031 + tSec * 0.11) * 14;
      const sat = isDark ? '82%' : '76%';
      const light = isDark ? '64%' : '54%';
      const alpha = isDark ? (0.075 + band * 0.125) : (0.085 + band * 0.105);
      ctx.strokeStyle = 'hsla(' + hue.toFixed(0) + ', ' + sat + ', ' + light + ', ' + alpha.toFixed(3) + ')';

      for (let i = 0; i < n; i++) {
        const p = pts[i];
        if (!animate) {
          p.u = foldAt(base, p.y, tSec);
          continue;
        }

        const target = foldAt(base, p.y, tSec);
        p.v += (target - p.u) * 52 * dt;
        const up = i > 0 ? pts[i - 1].u : p.u;
        const dn = i < n - 1 ? pts[i + 1].u : p.u;
        p.v += ((up + dn) * 0.5 - p.u) * 34 * dt;
        if (pointer.active) {
          const px = base + p.u;
          const dx = px - pointer.x;
          const dy = p.y - pointer.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < R2) {
            const d = Math.sqrt(d2) || 1;
            const f = 1 - d / R;
            const push = dx / d;
            p.v += (push * 300 * f * f + pointer.vx * 0.55 * f) * dt;
          }
        }
        p.v *= Math.exp(-2.4 * dt);
        if (p.v > 520) p.v = 520; else if (p.v < -520) p.v = -520;
        p.u += p.v * dt;
      }

      ctx.beginPath();
      const y0 = pts[0];
      ctx.moveTo(base + y0.u, y0.y);
      for (let i = 1; i < n - 1; i++) {
        const mx = (base + pts[i].u + base + pts[i + 1].u) / 2;
        const my = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(base + pts[i].u, pts[i].y, mx, my);
      }
      const last = pts[n - 1];
      ctx.lineTo(base + last.u, last.y);
      ctx.stroke();
    }
  }

  function frame(now) {
    if (document.hidden || paused) { raf = 0; return; }
    const dt = lastNow ? Math.min(0.033, (now - lastNow) / 1000) : 0.016;
    lastNow = now;
    draw(now * 0.001, true, dt);
    raf = requestAnimationFrame(frame);
  }

  function start() {
    layout();
    lastNow = 0;
    if (paused) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      return;
    }
    if (reduce.matches) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      draw(0, false, 0);
      return;
    }
    if (!raf) raf = requestAnimationFrame(frame);
  }

  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; start(); });
  }, { passive: true });

  window.addEventListener('pointermove', (e) => {
    pointer.active = true;
    pointer.tx = e.clientX;
    pointer.ty = e.clientY;
    if (pointer.x < -1000) { pointer.x = e.clientX; pointer.y = e.clientY; }
  }, { passive: true });
  window.addEventListener('pointerleave', () => { pointer.active = false; }, { passive: true });
  document.addEventListener('detailpagechange', (e) => {
    paused = !!e.detail?.open;
    if (paused) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      return;
    }
    lastNow = 0;
    if (!document.hidden && !reduce.matches && !raf) raf = requestAnimationFrame(frame);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !paused && !reduce.matches && !raf) { lastNow = 0; raf = requestAnimationFrame(frame); }
  });
  window.addEventListener('console-theme-change', () => {
    if (reduce.matches && !paused) draw(0, false, 0);
  });
  reduce.addEventListener?.('change', start);
  start();
}
