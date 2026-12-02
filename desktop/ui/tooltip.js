const AppTooltip = (() => {
  const OPEN_DELAY_MS = 400;
  const INSTANT_WINDOW_MS = 300;
  const VIEWPORT_MARGIN = 8;
  const GAP = 6;

  let tipEl = null;
  let activeTarget = null;
  let openTimer = null;
  let lastClosedAt = 0;
  let initialized = false;

  const isTruncated = (el) => {
    if (!el) return false;
    return (el.scrollWidth > (el.clientWidth || 0) + 1)
      || (el.scrollHeight > (el.clientHeight || 0) + 1);
  };

  const shouldShowFor = (el) => {
    if (!el) return false;
    const text = el.getAttribute('data-tooltip');
    if (!text) return false;
    if (el.hasAttribute('data-tooltip-truncate')) {
      return isTruncated(el);
    }
    return true;
  };

  const computeTooltipPosition = (targetRect, tipRect, viewport, avoidRect = null) => {
    const vw = viewport.width || 520;
    const vh = viewport.height || 680;
    const tw = Math.min(tipRect.width || 240, vw - VIEWPORT_MARGIN * 2);
    const th = tipRect.height || 36;

    let left = targetRect.left;
    if (avoidRect && left + tw > avoidRect.left - 4 && targetRect.bottom > avoidRect.top && targetRect.top < avoidRect.bottom) {
      // If tooltip would overlap right-side action buttons vertically, keep it strictly above/below
    }
    if (left + tw > vw - VIEWPORT_MARGIN) {
      left = vw - tw - VIEWPORT_MARGIN;
    }
    if (left < VIEWPORT_MARGIN) {
      left = VIEWPORT_MARGIN;
    }

    let placement = 'top';
    let top = targetRect.top - th - GAP;
    if (top < VIEWPORT_MARGIN) {
      const bottomCandidate = targetRect.bottom + GAP;
      if (bottomCandidate + th <= vh - VIEWPORT_MARGIN || targetRect.top < vh / 2) {
        top = Math.min(bottomCandidate, vh - th - VIEWPORT_MARGIN);
        placement = 'bottom';
      } else {
        top = VIEWPORT_MARGIN;
      }
    }

    const originY = placement === 'top' ? 'bottom' : 'top';
    return {
      left: Math.round(left),
      top: Math.round(top),
      placement,
      transformOrigin: `${originY} left`,
    };
  };

  const ensureEl = () => {
    if (tipEl || typeof document === 'undefined') return tipEl;
    tipEl = document.createElement('div');
    tipEl.id = 'appTooltip';
    tipEl.className = 'app-tooltip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.setAttribute('aria-hidden', 'true');
    document.body.appendChild(tipEl);
    return tipEl;
  };

  const renderContent = (el, text, subText) => {
    el.textContent = '';
    const main = document.createElement('div');
    main.className = 'app-tooltip-main';
    main.textContent = text;
    el.appendChild(main);
    if (subText) {
      const sub = document.createElement('div');
      sub.className = 'app-tooltip-sub';
      sub.textContent = subText;
      el.appendChild(sub);
    }
  };

  const showNow = (target, instant = false) => {
    if (!shouldShowFor(target)) return;
    const el = ensureEl();
    if (!el) return;

    if (activeTarget && activeTarget !== target) {
      activeTarget.removeAttribute('aria-describedby');
    }
    activeTarget = target;
    target.setAttribute('aria-describedby', 'appTooltip');

    const text = target.getAttribute('data-tooltip') || '';
    const subText = target.getAttribute('data-tooltip-sub') || '';
    renderContent(el, text, subText);

    if (instant) {
      el.setAttribute('data-instant', 'true');
    } else {
      el.removeAttribute('data-instant');
    }

    el.style.left = '0px';
    el.style.top = '0px';
    el.classList.add('is-measuring');
    el.classList.remove('is-visible');

    const targetRect = target.getBoundingClientRect();
    const tipRect = el.getBoundingClientRect();
    const actionsEl = target.closest('.sub-v2-card, .lib-row')?.querySelector('.sub-v2-actions, .lib-row-actions');
    const avoidRect = actionsEl ? actionsEl.getBoundingClientRect() : null;

    const pos = computeTooltipPosition(
      targetRect,
      tipRect,
      { width: window.innerWidth, height: window.innerHeight },
      avoidRect,
    );

    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
    el.style.setProperty('--transform-origin', pos.transformOrigin);
    el.setAttribute('aria-hidden', 'false');
    el.classList.remove('is-measuring');

    if (instant) {
      el.classList.add('is-visible');
    } else {
      requestAnimationFrame(() => {
        if (activeTarget === target) {
          el.classList.add('is-visible');
        }
      });
    }
  };

  const hide = () => {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = null;
    }
    if (activeTarget) {
      activeTarget.removeAttribute('aria-describedby');
      activeTarget = null;
      lastClosedAt = Date.now();
    }
    if (tipEl) {
      tipEl.classList.remove('is-visible', 'is-measuring');
      tipEl.setAttribute('aria-hidden', 'true');
    }
  };

  const scheduleShow = (target) => {
    if (!shouldShowFor(target)) return;
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = null;
    }
    const isInstant = Boolean(activeTarget) || (Date.now() - lastClosedAt < INSTANT_WINDOW_MS);
    if (isInstant) {
      showNow(target, true);
      return;
    }
    openTimer = setTimeout(() => {
      openTimer = null;
      showNow(target, false);
    }, OPEN_DELAY_MS);
  };

  const matchesFocusVisible = (el) => {
    try {
      return el.matches(':focus-visible');
    } catch {
      return true;
    }
  };

  const init = () => {
    if (initialized || typeof document === 'undefined') return;
    initialized = true;

    document.addEventListener('mouseover', (e) => {
      const target = e.target?.closest?.('[data-tooltip]');
      if (!target) return;
      if (activeTarget === target) return;
      scheduleShow(target);
    });

    document.addEventListener('mouseout', (e) => {
      const target = e.target?.closest?.('[data-tooltip]');
      if (!target) return;
      const related = e.relatedTarget;
      if (related && target.contains(related)) return;
      if (activeTarget === target || openTimer) {
        hide();
      }
    });

    document.addEventListener('focusin', (e) => {
      const target = e.target?.closest?.('[data-tooltip]');
      if (!target || !matchesFocusVisible(target)) return;
      scheduleShow(target);
    });

    document.addEventListener('focusout', (e) => {
      const target = e.target?.closest?.('[data-tooltip]');
      if (!target) return;
      hide();
    });

    document.addEventListener('mousedown', hide);
    document.addEventListener('scroll', hide, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hide();
    });
  };

  return {
    OPEN_DELAY_MS,
    INSTANT_WINDOW_MS,
    isTruncated,
    shouldShowFor,
    computeTooltipPosition,
    init,
    hide,
  };
})();

if (typeof module !== 'undefined') module.exports = AppTooltip;
