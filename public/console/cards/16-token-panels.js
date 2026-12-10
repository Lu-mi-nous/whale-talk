// 16 卡明细折叠面板交互：
//   1. 60fps Pointer + FLIP 拖动自定义排序（支持自动滚屏、丝滑落位、localStorage 持久化）；
//   2. 可打断的 WAAPI 展开 / 收起优雅动画（高度 + 透明度 + 轻位移 + 箭头旋转，支持批量错峰动画）。

const STORAGE_KEY_DEFAULT = 'qqBridge.tokenSectionsOrder.v1';

const GRIP_SVG = `<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true">
  <circle cx="2.5" cy="2.5" r="1.25"/><circle cx="7.5" cy="2.5" r="1.25"/>
  <circle cx="2.5" cy="7" r="1.25"/><circle cx="7.5" cy="7" r="1.25"/>
  <circle cx="2.5" cy="11.5" r="1.25"/><circle cx="7.5" cy="11.5" r="1.25"/>
</svg>`;

const CHEVRON_SVG = `<svg class="tk-chev" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5"/></svg>`;

function prefersReducedMotion() {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  } catch {
    return false;
  }
}

export function setupTokenCollapsiblePanels(sectionsEl, {
  storageKey = STORAGE_KEY_DEFAULT,
  onSyncToggleAll = null
} = {}) {
  if (!sectionsEl) {
    return {
      getPanels: () => [],
      setPanelOpen: () => {},
      setPanelsOpen: () => {}
    };
  }

  const getPanels = () => [...sectionsEl.querySelectorAll(':scope > details.tk-collapse[data-tk-sec]')];

  // ── 1. 恢复并持久化用户自定义排序 ──
  const loadOrder = () => {
    try {
      const raw = localStorage.getItem(storageKey);
      const arr = raw ? JSON.parse(raw) : null;
      return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : [];
    } catch {
      return [];
    }
  };
  const saveOrder = () => {
    try {
      const ids = getPanels().map((el) => el.dataset.tkSec).filter(Boolean);
      localStorage.setItem(storageKey, JSON.stringify(ids));
    } catch {}
  };

  const savedOrder = loadOrder();
  if (savedOrder.length) {
    const byId = new Map(getPanels().map((el) => [el.dataset.tkSec, el]));
    for (const id of savedOrder) {
      const el = byId.get(id);
      if (el) sectionsEl.appendChild(el);
    }
  }

  // 给每个面板补齐拖动手柄与展开/收起箭头（幂等）
  for (const panel of getPanels()) {
    const summary = panel.querySelector(':scope > summary');
    if (!summary) continue;
    const left = summary.querySelector('.tk-sum-left');
    if (left && !summary.querySelector('.tk-drag-handle')) {
      const grip = document.createElement('span');
      grip.className = 'tk-drag-handle';
      grip.title = '按住拖动调整卡片顺序';
      grip.setAttribute('aria-label', '拖动调整卡片顺序');
      grip.innerHTML = GRIP_SVG;
      left.prepend(grip);
    }
    const toggleBtn = summary.querySelector('.tk-toggle-btn');
    if (toggleBtn && !toggleBtn.querySelector('.tk-chev')) {
      toggleBtn.innerHTML = `<span class="tk-toggle-lbl"></span>${CHEVRON_SVG}`;
    }
  }

  // ── 2. 优雅展开 / 收起动画（Web Animations API，可随时打断反向）──
  const animState = new WeakMap();

  function clearBodyAnimStyles(body) {
    body.style.height = '';
    body.style.overflow = '';
    body.style.opacity = '';
    body.style.transform = '';
    body.style.marginTop = '';
    body.style.willChange = '';
  }

  function setPanelOpen(details, wantOpen, { immediate = false } = {}) {
    if (!details) return;
    const body = details.querySelector(':scope > .tk-sec-body');
    const prev = animState.get(details);
    const currentlyTargetOpen = prev ? prev.targetOpen : details.open;
    if (!immediate && currentlyTargetOpen === wantOpen && (!prev || prev.targetOpen === wantOpen)) {
      return;
    }

    if (immediate || !body || typeof body.animate !== 'function' || prefersReducedMotion()) {
      if (prev?.anim) {
        try { prev.anim.cancel(); } catch {}
      }
      animState.delete(details);
      details.classList.remove('is-opening', 'is-closing');
      if (body) clearBodyAnimStyles(body);
      details.open = Boolean(wantOpen);
      onSyncToggleAll?.();
      return;
    }

    // 捕获打断前的当前几何与透明度，避免连点时跳变
    const computed = details.open ? getComputedStyle(body) : null;
    const curHeight = details.open ? body.getBoundingClientRect().height : 0;
    const curOpacity = computed ? Number(computed.opacity) : 0;
    const curMargin = computed ? computed.marginTop : '0px';

    if (prev?.anim) {
      try { prev.anim.cancel(); } catch {}
    }

    if (wantOpen) {
      details.classList.remove('is-closing');
      details.classList.add('is-opening');
      if (!details.open) details.open = true;

      clearBodyAnimStyles(body);
      const targetHeight = Math.max(1, body.scrollHeight);
      const targetMargin = getComputedStyle(body).marginTop || '10px';

      body.style.overflow = 'hidden';
      body.style.willChange = 'height, opacity, transform';

      const anim = body.animate([
        {
          height: `${curHeight}px`,
          opacity: Number.isFinite(curOpacity) ? curOpacity : 0,
          transform: 'translate3d(0, -6px, 0)',
          marginTop: curHeight > 0 ? curMargin : '0px'
        },
        {
          height: `${targetHeight}px`,
          opacity: 1,
          transform: 'translate3d(0, 0, 0)',
          marginTop: targetMargin
        }
      ], {
        duration: 280,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
      });

      const token = { anim, targetOpen: true };
      animState.set(details, token);
      onSyncToggleAll?.();

      anim.onfinish = () => {
        if (animState.get(details) !== token) return;
        animState.delete(details);
        details.classList.remove('is-opening');
        clearBodyAnimStyles(body);
      };
      anim.oncancel = () => {
        if (animState.get(details) === token) animState.delete(details);
      };
    } else {
      if (!details.open) return;
      const startHeight = Math.max(0, curHeight || body.scrollHeight);
      const startOpacity = Number.isFinite(curOpacity) ? curOpacity : 1;
      const startMargin = curMargin || '10px';

      details.classList.remove('is-opening');
      details.classList.add('is-closing');
      body.style.overflow = 'hidden';
      body.style.willChange = 'height, opacity, transform';

      const anim = body.animate([
        {
          height: `${startHeight}px`,
          opacity: startOpacity,
          transform: 'translate3d(0, 0, 0)',
          marginTop: startMargin
        },
        {
          height: '0px',
          opacity: 0,
          transform: 'translate3d(0, -6px, 0)',
          marginTop: '0px'
        }
      ], {
        duration: 230,
        easing: 'cubic-bezier(0.4, 0, 0.2, 1)'
      });

      const token = { anim, targetOpen: false };
      animState.set(details, token);
      onSyncToggleAll?.();

      anim.onfinish = () => {
        if (animState.get(details) !== token) return;
        animState.delete(details);
        details.open = false;
        details.classList.remove('is-closing');
        clearBodyAnimStyles(body);
        onSyncToggleAll?.();
      };
      anim.oncancel = () => {
        if (animState.get(details) === token) animState.delete(details);
      };
    }
  }

  function setPanelsOpen(list, wantOpen) {
    const arr = Array.isArray(list) ? list : [];
    const reduced = prefersReducedMotion();
    arr.forEach((d, idx) => {
      if (reduced || idx === 0) {
        setPanelOpen(d, wantOpen);
      } else {
        setTimeout(() => setPanelOpen(d, wantOpen), idx * 28);
      }
    });
  }

  // ── 3. Pointer + FLIP 流畅拖动排序 ──
  const flipAnims = new WeakMap();
  let suppressClickUntil = 0;

  function runFlip(siblings, beforeRects) {
    if (prefersReducedMotion()) return;
    for (const el of siblings) {
      const prevTop = beforeRects.get(el);
      if (prevTop === undefined) continue;
      const nextTop = el.getBoundingClientRect().top;
      const dy = prevTop - nextTop;
      if (Math.abs(dy) < 0.5) continue;
      const old = flipAnims.get(el);
      if (old) {
        try { old.cancel(); } catch {}
      }
      if (typeof el.animate === 'function') {
        const anim = el.animate([
          { transform: `translate3d(0, ${dy}px, 0)` },
          { transform: 'translate3d(0, 0, 0)' }
        ], {
          duration: 240,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
        });
        flipAnims.set(el, anim);
        anim.onfinish = () => {
          if (flipAnims.get(el) === anim) flipAnims.delete(el);
        };
      }
    }
  }

  let drag = null;

  function endDrag(cancelled = false) {
    if (!drag) return;
    const d = drag;
    drag = null;

    if (d.rafId) cancelAnimationFrame(d.rafId);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);

    if (!d.started) return;

    suppressClickUntil = Date.now() + 260;
    const { card, placeholder } = d;
    const targetRect = placeholder.getBoundingClientRect();

    const finishDrop = () => {
      sectionsEl.classList.remove('tk-dragging-active');
      card.classList.remove('tk-dragging', 'tk-dropping');
      card.style.position = '';
      card.style.left = '';
      card.style.top = '';
      card.style.width = '';
      card.style.margin = '';
      card.style.transform = '';
      card.style.transformOrigin = '';
      card.style.zIndex = '';
      card.style.pointerEvents = '';
      if (placeholder.parentNode) {
        if (cancelled && d.originNext && d.originNext.parentNode === sectionsEl) {
          sectionsEl.insertBefore(card, d.originNext);
        } else {
          placeholder.parentNode.insertBefore(card, placeholder);
        }
        placeholder.remove();
      }
      if (!cancelled) saveOrder();
      onSyncToggleAll?.();
    };

    if (cancelled || prefersReducedMotion() || typeof card.animate !== 'function') {
      finishDrop();
      return;
    }

    card.classList.add('tk-dropping');
    const curTransform = card.style.transform || 'translate3d(0, 0, 0) scale(1.012)';
    const endX = targetRect.left - d.originLeft;
    const endY = targetRect.top - d.originTop;
    const dropAnim = card.animate([
      { transform: curTransform },
      { transform: `translate3d(${endX.toFixed(1)}px, ${endY.toFixed(1)}px, 0) scale(1)` }
    ], {
      duration: 190,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'forwards'
    });
    dropAnim.onfinish = () => {
      try { dropAnim.cancel(); } catch {}
      finishDrop();
    };
    dropAnim.oncancel = finishDrop;
  }

  function updateDragPosition() {
    if (!drag || !drag.started) return;
    drag.rafId = 0;

    // 接近视口上下边缘时自动平滑滚动
    const edge = 64;
    let scrollByY = 0;
    if (drag.clientY < edge) {
      scrollByY = -Math.round(((edge - drag.clientY) / edge) * 14);
    } else if (drag.clientY > window.innerHeight - edge) {
      scrollByY = Math.round(((drag.clientY - (window.innerHeight - edge)) / edge) * 14);
    }
    if (scrollByY !== 0) {
      window.scrollBy(0, scrollByY);
    }

    const deltaX = (drag.clientX - drag.startX) * 0.14;
    const deltaY = drag.clientY - drag.startY;
    drag.lastDeltaX = deltaX;
    drag.lastDeltaY = deltaY;
    drag.card.style.transform = `translate3d(${deltaX.toFixed(1)}px, ${deltaY.toFixed(1)}px, 0) scale(1.012)`;

    // 以指针垂直位置判断与同级卡片的重排位置（展开的高卡片也能跟手即时换位），触发 FLIP 动画
    const probeY = drag.clientY;
    const siblings = getPanels().filter((el) => el !== drag.card);

    let insertBeforeEl = null;
    for (const sib of siblings) {
      const r = sib.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      if (probeY < mid) {
        insertBeforeEl = sib;
        break;
      }
    }

    const currentNext = drag.placeholder.nextElementSibling === drag.card
      ? drag.card.nextElementSibling
      : drag.placeholder.nextElementSibling;
    const targetChanged = insertBeforeEl !== currentNext;

    if (targetChanged) {
      const beforeRects = new Map();
      for (const sib of siblings) beforeRects.set(sib, sib.getBoundingClientRect().top);

      if (insertBeforeEl) {
        sectionsEl.insertBefore(drag.placeholder, insertBeforeEl);
      } else {
        sectionsEl.appendChild(drag.placeholder);
      }

      runFlip(siblings, beforeRects);
    }

    if (scrollByY !== 0 && drag) {
      drag.rafId = requestAnimationFrame(updateDragPosition);
    }
  }

  function startDragging() {
    if (!drag || drag.started) return;
    drag.started = true;
    const { card } = drag;
    const rect = card.getBoundingClientRect();
    drag.originNext = card.nextElementSibling;
    drag.originLeft = rect.left;
    drag.originTop = rect.top;

    const placeholder = document.createElement('div');
    placeholder.className = 'tk-drag-placeholder';
    placeholder.style.height = `${rect.height}px`;
    drag.placeholder = placeholder;

    sectionsEl.insertBefore(placeholder, card);
    sectionsEl.classList.add('tk-dragging-active');

    card.classList.add('tk-dragging');
    card.style.position = 'fixed';
    card.style.left = `${rect.left}px`;
    card.style.top = `${rect.top}px`;
    card.style.width = `${rect.width}px`;
    card.style.margin = '0';
    card.style.zIndex = '900';
    card.style.pointerEvents = 'none';
    card.style.transformOrigin = 'top center';
    card.style.transform = 'translate3d(0, 0, 0) scale(1.012)';
  }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.clientX = e.clientX;
    drag.clientY = e.clientY;
    if (!drag.started) {
      const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
      if (dist < drag.threshold) return;
      startDragging();
    }
    e.preventDefault();
    if (!drag.rafId) {
      drag.rafId = requestAnimationFrame(updateDragPosition);
    }
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(false);
  }

  function onPointerCancel(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(true);
  }

  sectionsEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const summary = e.target?.closest?.('summary');
    if (!summary) return;
    const card = summary.parentElement;
    if (!card || !card.matches('details.tk-collapse[data-tk-sec]') || card.parentElement !== sectionsEl) return;
    if (e.target.closest('button, input, select, a')) return;

    const isHandle = Boolean(e.target.closest('.tk-drag-handle'));
    const isTogglePill = Boolean(e.target.closest('.tk-toggle-btn'));
    // 点右侧「展开/收起」按钮时不抢拖动，专心切换展开
    if (isTogglePill) return;

    drag = {
      pointerId: e.pointerId,
      card,
      startX: e.clientX,
      startY: e.clientY,
      clientX: e.clientX,
      clientY: e.clientY,
      lastDeltaX: 0,
      lastDeltaY: 0,
      threshold: isHandle ? 3 : 6,
      started: false,
      placeholder: null,
      originNext: null,
      rafId: 0
    };
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
  });

  // 拦截 summary 点击：改走优雅动画；刚拖动完或点手柄时不误触展开
  sectionsEl.addEventListener('click', (e) => {
    const summary = e.target?.closest?.('summary');
    if (!summary) return;
    const card = summary.parentElement;
    if (!card || !card.matches('details.tk-collapse[data-tk-sec]') || card.parentElement !== sectionsEl) return;
    if (e.target.closest('button, input, select, a')) return;

    e.preventDefault();
    if (Date.now() < suppressClickUntil) return;
    if (e.target.closest('.tk-drag-handle')) return;

    const prev = animState.get(card);
    const currentlyOpen = prev ? prev.targetOpen : card.open;
    setPanelOpen(card, !currentlyOpen);
  });

  return {
    getPanels,
    setPanelOpen,
    setPanelsOpen,
    isPanelEffectivelyOpen: (d) => {
      const prev = animState.get(d);
      return prev ? prev.targetOpen : Boolean(d?.open);
    }
  };
}
