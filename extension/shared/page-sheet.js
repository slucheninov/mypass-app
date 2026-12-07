// Closed-shadow chrome and the shared trusted-click and visibility guard.
var mypassPageSheet = (function () {
  const APPROVAL_VISIBLE_MS = 500;
  const MAX_FRAME_GAP_MS = 100;
  const RECT_EPSILON_PX = 1;
  const SHEET_VISIBILITY_TIMEOUT_MS = 1500;

  const SHEET_CSS = `
    section {
      --surface: #fff;
      --text: #182420;
      --muted: #485a52;
      --border: #d5dfd9;
      --button: #f4f7f5;
      --primary: #176247;
      --danger: #a32e3c;
      --focus: #127554;
      color-scheme: light dark;
      color: var(--text);
      background: var(--surface);
      font: 14px/1.5 system-ui, sans-serif;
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
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: 0 8px 24px #0003;
      padding: 20px;
      pointer-events: auto;
      animation: enter 180ms ease-out;
    }
    /* Visibility tracking requires the entrance to use translation alone. */
    @keyframes enter {
      from { transform: translateX(calc(100% + 16px)); }
      to { transform: translateX(0); }
    }
    @media (prefers-reduced-motion: reduce) { section { animation: none; } }
    @media (prefers-color-scheme: dark) {
      section {
        --surface: #18211d;
        --text: #f0f7f3;
        --muted: #b9c9c0;
        --border: #46564d;
        --button: #27352e;
        --primary: #176247;
        --danger: #a32e3c;
        --focus: #8adebd;
      }
    }
    header { display: flex; align-items: start; justify-content: space-between; gap: 12px; }
    h2 { margin: 0; font-size: 1.25em; }
    p, dl, ul { margin: 16px 0; }
    .retry:empty { margin: 0; }
    dl { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 8px 12px; }
    dt, .secondary { color: var(--muted); }
    dd { margin: 0; unicode-bidi: plaintext; }
    ul { list-style: none; padding: 0; display: grid; gap: 8px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    button {
      cursor: pointer;
      font: inherit;
      color: var(--text);
      background: var(--button);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 12px;
      text-align: start;
      overflow-wrap: anywhere;
    }
    button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
    button:hover { border-color: var(--focus); }
    button:disabled { cursor: default; opacity: .6; }
    .primary, .danger { background: var(--primary); color: #fff; }
    .danger { background: var(--danger); }
    .close { font-size: 20px; line-height: 1; padding: 7px 10px; }
    .candidate { display: grid; gap: 2px; width: 100%; }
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
    style.replaceSync(SHEET_CSS);
    root.adoptedStyleSheets = [style];

    const dialog = element('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-labelledby', 'mypass-sheet-title');
    const header = element('header');
    const heading = element('h2');
    heading.setAttribute('id', 'mypass-sheet-title');
    header.appendChild(heading);
    dialog.appendChild(header);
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
