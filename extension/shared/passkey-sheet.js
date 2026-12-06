// The worker owns the ceremony. This isolated-world controller renders one approval at a time.
var mypassPasskeySheet = (function () {
  const { t } = typeof require === 'function' ? require('./i18n.js') : mypassI18n;
  const { choosePasskeyPanel, preferredMatch, createConfirmMessage } =
    typeof require === 'function' ? require('./passkey-approval.js') : mypassPasskeyApproval;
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
  `;

  function createController({ document, send, now = Date.now }) {
    const view = document.defaultView;
    let active = null;
    let disposed = false;

    function element(tag, text) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function ownsFocus(state) {
      return state.host.isConnected && document.hasFocus()
        && document.activeElement === state.host && !!state.root.activeElement;
    }

    function close(state, restoreFocus = true) {
      if (!state || active !== state) return;
      const restore = restoreFocus && ownsFocus(state) && state.priorFocus?.isConnected;
      active = null;
      view.clearTimeout(state.timer);
      view.clearTimeout(state.approvalTimer);
      view.clearTimeout(state.visibilityTimer);
      stopGeometryFrame(state);
      state.observer.disconnect();
      document.removeEventListener('visibilitychange', state.onVisibilityChange, true);
      view.removeEventListener('pagehide', state.onExit);
      view.removeEventListener('resize', state.onGeometryChange);
      view.removeEventListener('scroll', state.onGeometryChange);
      state.dialog.removeEventListener('scroll', state.onGeometryChange);
      state.host.remove();
      if (restore) state.priorFocus.focus({ preventScroll: true });
    }

    function isLive(state) {
      if (active !== state) return false;
      if (now() >= state.model.deadlineMs) {
        close(state);
        return false;
      }
      if (!state.host.isConnected) {
        if (!state.sawVisiblePanel) notifyUnavailable(state);
        else close(state);
        return false;
      }
      return true;
    }

    function sameRect(a, b) {
      return Math.abs(a.x - b.x) <= RECT_EPSILON_PX
        && Math.abs(a.y - b.y) <= RECT_EPSILON_PX
        && Math.abs(a.width - b.width) <= RECT_EPSILON_PX
        && Math.abs(a.height - b.height) <= RECT_EPSILON_PX;
    }

    function recordGeometry(state, node, hostRect) {
      const buttonRect = node.getBoundingClientRect();
      const previous = state.buttonVisibility.get(node);
      // Keep the clock's original rects so repeated subpixel changes cannot accumulate.
      if (previous && sameRect(previous.buttonRect, buttonRect) && sameRect(previous.hostRect, hostRect)) {
        return true;
      }
      state.buttonVisibility.set(node, { since: view.performance.now(), buttonRect, hostRect });
      return false;
    }

    function sampleGeometry(state) {
      let hostRect;
      for (const [node, sample] of state.buttonVisibility) {
        if (!sample) continue;
        hostRect ??= state.host.getBoundingClientRect();
        recordGeometry(state, node, hostRect);
      }
    }

    function stopGeometryFrame(state) {
      state.lastFrameAt = null;
      if (state.geometryFrame === null) return;
      view.cancelAnimationFrame(state.geometryFrame);
      state.geometryFrame = null;
    }

    function restartVisibilityClocks(state, since) {
      for (const sample of state.buttonVisibility.values()) {
        if (sample) sample.since = since;
      }
    }

    function updateGeometryFrame(state) {
      if (document.hidden) {
        stopGeometryFrame(state);
        return;
      }
      for (const sample of state.buttonVisibility.values()) {
        if (!sample) continue;
        if (state.geometryFrame !== null) return;
        // Movement can occur between visibility notifications, including after the guard matures.
        const previousFrameAt = state.lastFrameAt ?? view.performance.now();
        state.geometryFrame = view.requestAnimationFrame(() => {
          state.geometryFrame = null;
          if (!isLive(state)) return;
          const frameAt = view.performance.now();
          if (frameAt - previousFrameAt > MAX_FRAME_GAP_MS) restartVisibilityClocks(state, frameAt);
          state.lastFrameAt = frameAt;
          sampleGeometry(state);
          updateGeometryFrame(state);
        });
        return;
      }
      stopGeometryFrame(state);
    }

    function recordVisibility(state, entries) {
      if (active !== state) return;
      let hostRect;
      for (const { target, isVisible } of entries) {
        if (target === state.dialog && isVisible === true) {
          state.sawVisiblePanel = true;
          view.clearTimeout(state.visibilityTimer);
          state.observer.unobserve(target);
        }
        if (state.buttonVisibility.has(target)) {
          if (isVisible === true) {
            hostRect ??= state.host.getBoundingClientRect();
            recordGeometry(state, target, hostRect);
          } else {
            state.buttonVisibility.set(target, null);
          }
        }
      }
      updateGeometryFrame(state);
    }

    function approvalVisible(state, node) {
      if (document.hidden) return false;
      // Apply any occlusion already recorded by the browser before it runs the
      // observer callback. Native keyboard activation generates this same click.
      recordVisibility(state, state.observer.takeRecords());
      const sample = state.buttonVisibility.get(node);
      if (!sample) return false;
      const checkedAt = view.performance.now();
      if (state.lastFrameAt === null || checkedAt - state.lastFrameAt > MAX_FRAME_GAP_MS) {
        // A pending frame ID alone does not prove that its callback will run.
        restartVisibilityClocks(state, checkedAt);
        stopGeometryFrame(state);
        updateGeometryFrame(state);
        return false;
      }
      // A button can move or resize without a new visibility notification.
      return recordGeometry(state, node, state.host.getBoundingClientRect())
        && checkedAt - sample.since >= APPROVAL_VISIBLE_MS;
    }

    function button(state, parent, label, action, { className, needsVisibility } = {}) {
      const node = element('button', label);
      node.type = 'button';
      if (className) node.setAttribute('class', className);
      node.addEventListener('click', (event) => {
        if (event.isTrusted !== true || !isLive(state) || !state.dialog.contains(node)) return;
        event.stopPropagation();
        if (needsVisibility && (disableExpiredApproval(state) || !approvalVisible(state, node))) return;
        action();
      });
      parent.appendChild(node);
      if (needsVisibility) {
        state.buttonVisibility.set(node, null);
        state.observer.observe(node);
      }
      return node;
    }

    function sendSheetMessage(state, message) {
      try {
        Promise.resolve(send({ ...message, sheetId: state.model.sheetId })).catch(() => {});
      } catch {
        // The extension context may have gone away while the sheet was open.
      }
    }

    function submit(state, message) {
      // Retire the surface before sending. A late reply has no UI to update.
      close(state);
      sendSheetMessage(state, message);
    }

    function notifyUnavailable(state) {
      sendSheetMessage(state, { type: 'passkeySheetUnavailable', requestId: state.model.requestId });
      close(state);
    }

    function disableExpiredApproval(state) {
      if (now() <= state.model.approvalCutoffMs) return false;
      const moveFocus = ownsFocus(state) && state.buttonVisibility.has(state.root.activeElement);
      for (const node of state.buttonVisibility.keys()) {
        node.disabled = true;
        state.observer.unobserve(node);
      }
      state.buttonVisibility.clear();
      stopGeometryFrame(state);
      state.retryNote.textContent ||= t('passkeySheetApprovalExpired');
      if (moveFocus) state.closeButton.focus({ preventScroll: true });
      return true;
    }

    function cancel(state) {
      submit(state, { type: 'passkeyCancelUI', requestId: state.model.requestId });
    }

    function details(parent, model, match, picker) {
      const list = element('dl');
      const rows = [
        [t('detailWebsite'), model.rpId || t('unknownWebsite')],
        [t('detailOrigin'), model.originUrl || t('unknownOrigin')]
      ];
      if (!picker) rows.unshift(
        [t('detailEntry'), match ? match.title : model.rpId],
        [t('detailAccount'), match?.username || t('notProvided')]
      );
      for (const [label, value] of rows) {
        list.appendChild(element('dt', label));
        list.appendChild(element('dd', value));
      }
      parent.appendChild(list);
    }

    function render(state, panel, match) {
      const { model, heading, body, closeButton } = state;
      const { kind, requestId, matches } = model;
      const picker = panel === 'passkey-picker';
      const replace = panel === 'passkey-replace';
      const titleKey = {
        'passkey-picker': 'chooseEntry',
        'passkey-use': 'passkeyUseTitle',
        'passkey-save': 'passkeySaveTitle',
        'passkey-replace': 'passkeyReplaceTitle'
      }[panel];
      heading.textContent = t(titleKey);
      for (const node of state.buttonVisibility.keys()) state.observer.unobserve(node);
      state.buttonVisibility.clear();
      stopGeometryFrame(state);
      body.textContent = '';
      if (!picker && !match) body.appendChild(element('p', t('passkeyNewEntryNote')));
      details(body, model, match, picker);
      if (replace) body.appendChild(element('p', t('passkeyReplaceHelper')));

      const approve = (entryId) => submit(state, { type: 'passkeyGetApprove', requestId, entryId });
      const save = (entryId, replaceExisting = false) => submit(state, createConfirmMessage(requestId, entryId, replaceExisting));
      const actions = element('div');
      actions.setAttribute('class', 'actions');
      if (picker) {
        const list = element('ul');
        for (const candidate of matches) {
          const item = element('li');
          const select = button(state, item, '', () => {
            if (kind === 'get') {
              approve(candidate.id);
            } else {
              const targetPanel = choosePasskeyPanel({ ...model, preferredEntryId: candidate.id });
              render(state, targetPanel, candidate);
            }
          }, { className: 'candidate', needsVisibility: true });
          select.appendChild(element('bdi', candidate.title));
          if (candidate.username) {
            const account = element('bdi', candidate.username);
            account.setAttribute('class', 'secondary');
            select.appendChild(account);
          }
          if (candidate.hasPasskey) {
            const badge = element('span', t('passkeyBadge'));
            badge.setAttribute('class', 'secondary');
            select.appendChild(badge);
          }
          list.appendChild(item);
        }
        body.appendChild(list);
        if (state.preferred) {
          button(state, actions, t('back'), () => render(state, state.initialPanel, state.preferred));
        }
      } else if (kind === 'get') {
        button(state, actions, t('approve'), () => approve(match.id), { className: 'primary', needsVisibility: true });
      } else {
        button(state, actions, t(replace ? 'replace' : 'save'), () => save(match?.id, replace),
          { className: replace ? 'danger' : 'primary', needsVisibility: true });
        if (matches.length > 1) {
          button(state, actions, t('chooseEntry'), () => render(state, 'passkey-picker'), { needsVisibility: true });
        }
      }
      if (kind === 'create' && (picker || match)) {
        button(state, actions, t('passkeySaveAsNewEntry'), () => save(null), { needsVisibility: true });
      }
      button(state, actions, t('cancel'), () => cancel(state));
      body.appendChild(actions);
      disableExpiredApproval(state);
      if (state.host.isConnected) {
        state.dialog.scrollTop = 0;
        closeButton.focus({ preventScroll: true });
      }
    }

    function onKeyDown(state, event) {
      if (event.isTrusted !== true || !isLive(state) || !ownsFocus(state)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel(state);
      } else if (event.key === 'Tab') {
        const buttons = Array.from(state.dialog.querySelectorAll('button')).filter((node) => !node.disabled);
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        const focused = state.root.activeElement;
        const atBoundary = focused === state.dialog || focused === (event.shiftKey ? first : last);
        if (atBoundary) {
          event.preventDefault();
          event.stopPropagation();
          (event.shiftKey ? last : first).focus();
        }
      }
    }

    function show(model) {
      if (disposed || !Array.isArray(model?.matches)
        || !Number.isFinite(model.approvalCutoffMs) || !Number.isFinite(model.deadlineMs)
        || model.approvalCutoffMs >= model.deadlineMs || now() >= model.deadlineMs) return false;
      const panel = choosePasskeyPanel(model);
      if (!panel) return false;
      // Re-showing the same request and sheet is idempotent by design.
      if (active?.model.requestId === model.requestId && active.model.sheetId === model.sheetId) {
        return isLive(active);
      }
      close(active);
      if (typeof view.IntersectionObserver !== 'function'
        || !('isVisible' in (view.IntersectionObserverEntry?.prototype ?? {}))) return false;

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
      dialog.setAttribute('tabindex', '-1');
      dialog.setAttribute('aria-labelledby', 'passkey-sheet-title');
      const header = element('header');
      const heading = element('h2');
      heading.setAttribute('id', 'passkey-sheet-title');
      header.appendChild(heading);
      const retryNote = element('p');
      retryNote.setAttribute('role', 'status');
      retryNote.setAttribute('class', 'secondary retry');
      const body = element('div');
      dialog.appendChild(header);
      dialog.appendChild(retryNote);
      dialog.appendChild(body);
      root.appendChild(dialog);

      const state = {
        model, host, root, dialog, heading, retryNote, body, buttonVisibility: new Map(), sawVisiblePanel: false,
        geometryFrame: null, lastFrameAt: null,
        priorFocus: document.activeElement,
        initialPanel: panel,
        preferred: preferredMatch(model),
        onExit(event) {
          if (event.isTrusted === true) close(state, false);
        },
        onVisibilityChange(event) {
          if (event.isTrusted !== true || !isLive(state)) return;
          restartVisibilityClocks(state, view.performance.now());
          updateGeometryFrame(state);
        },
        onGeometryChange(event) {
          if (event.isTrusted === true && isLive(state)) sampleGeometry(state);
        }
      };
      try {
        state.observer = new view.IntersectionObserver(
          (entries) => recordVisibility(state, entries), { trackVisibility: true, delay: 100 }
        );
        if (state.observer.trackVisibility !== true) return false;
      } catch {
        return false;
      }
      state.closeButton = button(state, header, '×', () => cancel(state), { className: 'close' });
      state.closeButton.setAttribute('aria-label', t('cancel'));
      dialog.addEventListener('pointerdown', (event) => {
        if (event.isTrusted === true && isLive(state)) dialog.focus({ preventScroll: true });
      });
      dialog.addEventListener('keydown', (event) => onKeyDown(state, event));
      render(state, panel, state.preferred || model.matches?.[0]);

      active = state;
      document.addEventListener('visibilitychange', state.onVisibilityChange, true);
      view.addEventListener('pagehide', state.onExit);
      view.addEventListener('resize', state.onGeometryChange);
      view.addEventListener('scroll', state.onGeometryChange);
      dialog.addEventListener('scroll', state.onGeometryChange);
      state.timer = view.setTimeout(() => close(state), Math.max(0, model.deadlineMs - now()));
      state.approvalTimer = view.setTimeout(() => {
        if (isLive(state)) disableExpiredApproval(state);
      }, Math.max(0, model.approvalCutoffMs - now() + 1));
      state.visibilityTimer = view.setTimeout(() => {
        recordVisibility(state, state.observer.takeRecords());
        if (active === state && now() < model.deadlineMs && !state.sawVisiblePanel) {
          notifyUnavailable(state);
        }
      }, SHEET_VISIBILITY_TIMEOUT_MS);
      state.observer.observe(dialog);
      document.documentElement.appendChild(host);
      if (!isLive(state)) return false;
      state.closeButton.focus({ preventScroll: true });
      return isLive(state);
    }

    function dismiss({ requestId, sheetId }) {
      if (active?.model.requestId === requestId && active.model.sheetId === sheetId) close(active);
    }

    function dispose() {
      disposed = true;
      close(active);
    }

    return { show, dismiss, dispose };
  }

  return { createController };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassPasskeySheet;
}
