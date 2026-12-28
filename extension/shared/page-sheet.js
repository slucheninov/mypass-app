// Closed-shadow chrome and the shared trusted-click and visibility guard.
var mypassPageSheet = (function () {
  const design = typeof require === 'function' ? require('./design.js') : mypassDesign;
  const i18n = typeof require === 'function' ? require('./i18n.js') : mypassI18n;
  const APPROVAL_VISIBLE_MS = 500;
  const MAX_FRAME_GAP_MS = 100;
  const RECT_EPSILON_PX = 1;
  const SHEET_VISIBILITY_TIMEOUT_MS = 1500;

  const SHEET_CSS = `
    section {
      color: var(--text);
      background: var(--popover);
      font: var(--font-size-md)/var(--line-height) var(--font);
      direction: ltr;
      box-sizing: border-box;
      position: absolute;
      top: 16px;
      right: 16px;
      width: 360px;
      max-width: calc(100vw - 32px);
      max-height: calc(100vh - 32px);
      overflow-y: auto;
      overscroll-behavior: contain;
      overflow-wrap: anywhere;
      border: var(--sep);
      border-radius: var(--radius-sheet);
      box-shadow: var(--shadow);
      padding: var(--space-6);
      pointer-events: auto;
      animation: enter var(--motion);
    }
    /* Visibility tracking requires the entrance to use translation alone. */
    @keyframes enter {
      from { transform: translateX(calc(100% + 16px)); }
      to { transform: translateX(0); }
    }
    @media (prefers-reduced-motion: reduce) { section { animation: none; } }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-5);
      margin: 0 0 var(--space-5);
    }
    ${design.BRAND_CSS}
    h2 { margin: 0; font-size: var(--font-size-lg); line-height: 1.3; }
    p, dl, ul { margin: var(--space-5) 0; }
    .retry:empty { margin: 0; }
    dl { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: var(--space-4) var(--space-5); }
    dt, .secondary { color: var(--text-2); }
    dd { margin: 0; unicode-bidi: plaintext; }
    ul { list-style: none; padding: 0; display: grid; gap: var(--space-2); }
    .actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: var(--space-3); margin-top: var(--space-5); }
    button {
      cursor: pointer;
      font: inherit;
      color: var(--text);
      background: var(--control-bg);
      border: 1px solid var(--control-border);
      border-radius: var(--radius);
      padding: var(--space-2) var(--space-4);
      min-height: var(--field-height);
      text-align: start;
      overflow-wrap: anywhere;
    }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    button:hover { border-color: var(--accent); }
    button:disabled { cursor: default; opacity: .6; }
    .primary, .danger { font-weight: 600; }
    .primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
    .danger { background: var(--danger); border-color: var(--danger); color: var(--danger-text); }
    .primary:hover, .danger:hover { box-shadow: inset 0 0 0 1px currentColor; }
    .close {
      flex: none;
      min-height: 26px;
      min-width: 26px;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--text-2);
      text-align: center;
      font-size: 19px;
      line-height: 1;
    }
    .close:hover { background: var(--hover); }
    .candidate {
      box-sizing: border-box;
      display: grid;
      gap: var(--space-1);
      width: 100%;
      padding: var(--space-3) var(--space-4);
      border-radius: var(--radius-row);
    }
    li.candidate { background: var(--canvas); }
    button.candidate:hover, button.candidate:focus-visible { background: var(--selected-tint); }
    .candidate > bdi:first-child { font-weight: 600; }
    .candidate .secondary { font-size: var(--font-size-sm); }
    button.candidate:hover .secondary, button.candidate:focus-visible .secondary { color: var(--text); }
    /* Resolve each generated label as its own bidi paragraph, including punctuation. */
    [data-label] { display: block; unicode-bidi: plaintext; }
    [data-label]::before { content: attr(data-label); }
  `;

  function mountPageSheet({
    document, deadlineMs, now, onUnavailable, onEscape, onClose, focusPolicy,
    trackPanelOcclusion = false, onFirstVisible
  }) {
    const view = document.defaultView;
    if (typeof view.IntersectionObserver !== 'function'
      || !('isVisible' in (view.IntersectionObserverEntry?.prototype ?? {}))) return null;

    function element(tag, text) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function summaryLabel(tag, label) {
      // Blink's find-in-page searches text nodes even in a closed shadow root.
      const node = element(tag);
      node.setAttribute('data-label', label);
      return node;
    }

    const host = element('div');
    host.style.setProperty('all', 'initial', 'important');
    host.style.setProperty('position', 'fixed', 'important');
    host.style.setProperty('inset', '0', 'important');
    host.style.setProperty('z-index', '2147483647', 'important');
    host.style.setProperty('overflow', 'hidden', 'important');
    host.style.setProperty('pointer-events', 'none', 'important');
    const root = host.attachShadow({ mode: 'closed' });
    const style = new view.CSSStyleSheet();
    style.replaceSync(SHEET_CSS + design.tokens('section'));
    root.adoptedStyleSheets = [style];

    const dialog = element('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-labelledby', 'mypass-sheet-title');
    const header = element('header');
    const heading = element('h2');
    heading.setAttribute('id', 'mypass-sheet-title');
    header.appendChild(design.brand(document, i18n.t('extName')));
    dialog.appendChild(header);
    dialog.appendChild(heading);
    root.appendChild(dialog);

    let priorFocus;
    const buttonVisibility = new Map();
    const keyTarget = focusPolicy === 'dialog' ? dialog : document;
    let closed = false;
    let sawVisiblePanel = false;
    let geometryFrame = null;
    let lastFrameAt = null;
    let timer;
    let visibilityTimer;
    let observer;
    try {
      observer = new view.IntersectionObserver(recordVisibility, { trackVisibility: true, delay: 100 });
      if (observer.trackVisibility !== true) {
        observer.disconnect();
        return null;
      }
    } catch {
      return null;
    }

    function ownsFocus() {
      return host.isConnected && document.hasFocus()
        && document.activeElement === host && !!root.activeElement;
    }

    function close(restoreFocus = true, reason) {
      if (closed) return;
      const restore = restoreFocus && ownsFocus() && priorFocus?.isConnected;
      closed = true;
      view.clearTimeout(timer);
      clearVisibilityTimer();
      stopGeometryFrame();
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange, true);
      keyTarget.removeEventListener('keydown', onKeyDown, true);
      view.removeEventListener('pagehide', onExit);
      view.removeEventListener('resize', onGeometryChange);
      view.removeEventListener('scroll', onGeometryChange);
      dialog.removeEventListener('scroll', onGeometryChange);
      host.remove();
      if (restore) priorFocus.focus({ preventScroll: true });
      onClose?.(reason);
    }

    function unavailable() {
      onUnavailable();
      close();
    }

    function isLive() {
      if (closed) return false;
      if (now() >= deadlineMs) {
        close(true, 'expired');
        return false;
      }
      if (!host.isConnected) {
        if (!sawVisiblePanel) unavailable();
        else close(false, 'detached');
        return false;
      }
      return true;
    }

    function onKeyDown(event) {
      if (event.key !== 'Escape' || event.isTrusted !== true || !isLive()) return;
      if (focusPolicy === 'dialog' && !ownsFocus()) return;
      if (ownsFocus()) {
        event.preventDefault();
        event.stopPropagation();
      }
      onEscape();
    }

    function onExit(event) {
      if (event.isTrusted === true) close(false, 'pagehide');
    }

    function onVisibilityChange(event) {
      if (event.isTrusted !== true || !isLive()) return;
      if (onFirstVisible && !sawVisiblePanel && !document.hidden) {
        observer.unobserve(dialog);
        observer.observe(dialog);
      }
      restartVisibilityClocks(view.performance.now());
      updateGeometryFrame();
    }

    function onGeometryChange(event) {
      if (event.isTrusted === true && isLive()) sampleGeometry();
    }

    function sameRect(a, b) {
      return Math.abs(a.x - b.x) <= RECT_EPSILON_PX
        && Math.abs(a.y - b.y) <= RECT_EPSILON_PX
        && Math.abs(a.width - b.width) <= RECT_EPSILON_PX
        && Math.abs(a.height - b.height) <= RECT_EPSILON_PX;
    }

    function recordGeometry(node, hostRect) {
      const buttonRect = node.getBoundingClientRect();
      const previous = buttonVisibility.get(node);
      // Keep the clock's original rects so repeated subpixel changes cannot accumulate.
      if (previous && sameRect(previous.buttonRect, buttonRect) && sameRect(previous.hostRect, hostRect)) {
        return true;
      }
      buttonVisibility.set(node, { since: view.performance.now(), buttonRect, hostRect });
      return false;
    }

    function sampleGeometry() {
      let hostRect;
      for (const [node, sample] of buttonVisibility) {
        if (!sample) continue;
        hostRect ??= host.getBoundingClientRect();
        recordGeometry(node, hostRect);
      }
    }

    function stopGeometryFrame() {
      lastFrameAt = null;
      if (geometryFrame === null) return;
      view.cancelAnimationFrame(geometryFrame);
      geometryFrame = null;
    }

    function restartVisibilityClocks(since) {
      for (const sample of buttonVisibility.values()) {
        if (sample) sample.since = since;
      }
    }

    function updateGeometryFrame() {
      if (document.hidden) {
        stopGeometryFrame();
        return;
      }
      for (const sample of buttonVisibility.values()) {
        if (!sample) continue;
        if (geometryFrame !== null) return;
        // Movement can occur between visibility notifications, including after the guard matures.
        const previousFrameAt = lastFrameAt ?? view.performance.now();
        geometryFrame = view.requestAnimationFrame(() => {
          geometryFrame = null;
          if (!isLive()) return;
          const frameAt = view.performance.now();
          if (frameAt - previousFrameAt > MAX_FRAME_GAP_MS) restartVisibilityClocks(frameAt);
          lastFrameAt = frameAt;
          sampleGeometry();
          updateGeometryFrame();
        });
        return;
      }
      stopGeometryFrame();
    }

    function clearVisibilityTimer() {
      view.clearTimeout(visibilityTimer);
      visibilityTimer = undefined;
    }

    function armVisibilityTimer() {
      if (visibilityTimer !== undefined) return;
      const watchdog = view.setTimeout(() => {
        recordVisibility(observer.takeRecords());
        if (!closed && visibilityTimer === watchdog && now() < deadlineMs) unavailable();
      }, SHEET_VISIBILITY_TIMEOUT_MS);
      visibilityTimer = watchdog;
    }

    function recordVisibility(entries) {
      if (closed || (onFirstVisible && !isLive())) return;
      let hostRect;
      for (const { target, isVisible } of entries) {
        if (target === dialog) {
          if (isVisible === true && (!onFirstVisible || !document.hidden)) {
            const first = !sawVisiblePanel;
            sawVisiblePanel = true;
            clearVisibilityTimer();
            if (!trackPanelOcclusion) observer.unobserve(target);
            if (first) onFirstVisible?.();
          } else if (trackPanelOcclusion) {
            armVisibilityTimer();
          }
        }
        if (buttonVisibility.has(target)) {
          if (isVisible === true) {
            hostRect ??= host.getBoundingClientRect();
            recordGeometry(target, hostRect);
          } else {
            buttonVisibility.set(target, null);
          }
        }
      }
      updateGeometryFrame();
    }

    function approvalVisible(node) {
      if (document.hidden) return false;
      // Apply any occlusion already recorded by the browser before it runs the
      // observer callback. Native keyboard activation generates this same click.
      recordVisibility(observer.takeRecords());
      const sample = buttonVisibility.get(node);
      if (!sample) return false;
      const checkedAt = view.performance.now();
      if (lastFrameAt === null || checkedAt - lastFrameAt > MAX_FRAME_GAP_MS) {
        // A pending frame ID alone does not prove that its callback will run.
        restartVisibilityClocks(checkedAt);
        stopGeometryFrame();
        updateGeometryFrame();
        return false;
      }
      // A button can move or resize without a new visibility notification.
      return recordGeometry(node, host.getBoundingClientRect())
        && checkedAt - sample.since >= APPROVAL_VISIBLE_MS;
    }

    function button(parent, label, action, { className, needsVisibility, canActivate } = {}) {
      const node = element('button', label);
      node.type = 'button';
      if (className) node.setAttribute('class', className);
      node.addEventListener('click', (event) => {
        if (event.isTrusted !== true || !isLive() || node.disabled || !dialog.contains(node)) return;
        event.stopPropagation();
        if (needsVisibility && (canActivate?.() === false || !approvalVisible(node))) return;
        action();
      });
      parent.appendChild(node);
      if (needsVisibility) {
        buttonVisibility.set(node, null);
        observer.observe(node);
      }
      return node;
    }

    function clearGuardedButtons() {
      for (const node of buttonVisibility.keys()) observer.unobserve(node);
      buttonVisibility.clear();
      stopGeometryFrame();
    }

    function start(beforeMount) {
      // A replacement may restore focus from the outgoing sheet to the page.
      beforeMount?.();
      if (closed) return false;
      priorFocus = document.activeElement;
      document.addEventListener('visibilitychange', onVisibilityChange, true);
      keyTarget.addEventListener('keydown', onKeyDown, true);
      view.addEventListener('pagehide', onExit);
      view.addEventListener('resize', onGeometryChange);
      view.addEventListener('scroll', onGeometryChange);
      dialog.addEventListener('scroll', onGeometryChange);
      timer = view.setTimeout(() => close(true, 'expired'), Math.max(0, deadlineMs - now()));
      armVisibilityTimer();
      observer.observe(dialog);
      document.documentElement.appendChild(host);
      return isLive();
    }

    return {
      dialog, root, header, heading, element, summaryLabel, button, start, close, ownsFocus, isLive,
      clearGuardedButtons, guardedButtons: buttonVisibility.keys.bind(buttonVisibility),
      isGuarded: buttonVisibility.has.bind(buttonVisibility)
    };
  }

  return { mountPageSheet };
})();

if (typeof module !== 'undefined') module.exports = mypassPageSheet;
