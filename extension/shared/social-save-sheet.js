// The isolated card shares the page sheet's focus, visibility and lifetime rules.
var mypassSocialSaveSheet = (function () {
  const { t } = typeof require === 'function' ? require('./i18n.js') : mypassI18n;
  const { mountPageSheet } = typeof require === 'function' ? require('./page-sheet.js') : mypassPageSheet;
  const { buildProviderMark, PROVIDER_NAMES } =
    typeof require === 'function' ? require('./social-sign-in.js') : mypassSocialSignIn;

  function createController({ document, send, onObservationChanged, now = Date.now }) {
    const view = document.defaultView;
    let active = null;
    let disposed = false;

    function show(model) {
      if (disposed || document.hidden || !Object.hasOwn(PROVIDER_NAMES, model?.provider)
        || !Number.isFinite(model.deadlineMs) || now() >= model.deadlineMs) return false;
      if (active?.model.cardId === model.cardId) return active.shell.isLive();
      active?.shell.close();

      const state = { model, terminal: false, receipted: false, announcementTimer: undefined };
      const canActivate = () => state.receipted && !state.terminal;

      async function noteVisible() {
        let reply;
        try {
          reply = await send({ type: 'socialSaveCardVisible', cardId: model.cardId });
        } catch {
          // A lost worker connection leaves the toolbar fallback.
        }
        if (active !== state || state.terminal || !shell.isLive()) return;
        if (reply?.type === 'ok') state.receipted = true;
        else shell.close();
      }

      function removeControls() {
        if (shell.ownsFocus()) shell.dialog.focus({ preventScroll: true });
        shell.clearGuardedButtons();
        close.remove();
        actions.remove();
      }

      function announce(label) {
        if (state.announcementTimer !== undefined || !shell.isLive()) return;
        state.terminal = true;
        removeControls();
        question.remove();
        status.textContent = t(label);
        state.announcementTimer = view.setTimeout(() => shell.close(), 1_000);
      }
      state.announce = announce;

      async function act(action) {
        if (state.terminal) return;
        state.terminal = true;
        removeControls();
        if (action === 'close' || action === 'unavailable') shell.close();

        let reply;
        try {
          reply = await send({ type: 'socialSaveCardAction', cardId: model.cardId, action });
        } catch {
          // The card retires if the worker can no longer service it.
        }
        if (active !== state || state.announcementTimer !== undefined || !shell.isLive()) return;
        if (reply?.type === 'ok') {
          onObservationChanged();
          if (action === 'save') {
            announce('socialSaveCardSaved');
            return;
          }
        } else if (reply?.type === 'locked' && action === 'save') {
          announce('myPassLocked');
          return;
        }
        shell.close();
      }

      const shell = mountPageSheet({
        document, deadlineMs: model.deadlineMs, now,
        onFirstVisible: noteVisible,
        onEscape: () => void act('close'),
        onUnavailable: () => void act('unavailable'),
        onClose(reason) {
          active = null;
          view.clearTimeout(state.announcementTimer);
          if (reason) void act('close');
        }
      });
      if (!shell) return false;
      state.shell = shell;
      const { dialog, heading, header, element, summaryLabel, button } = shell;
      dialog.setAttribute('tabindex', '-1');
      dialog.appendChild(heading);
      header.appendChild(element('strong', t('extName')));
      const provider = PROVIDER_NAMES[model.provider];
      const label = t('socialSaveCardTitle', [provider, model.host]);
      heading.setAttribute('aria-label', label);
      Object.assign(heading.style, { display: 'flex', alignItems: 'baseline', gap: '8px' });
      const mark = buildProviderMark(document, model.provider, provider);
      mark.setAttribute('aria-hidden', 'true');
      Object.assign(mark.style, {
        display: 'inline-grid', placeItems: 'center', flex: '0 0 22px', height: '22px',
        borderRadius: '50%', color: '#fff', fontSize: '14px'
      });
      heading.appendChild(mark);
      heading.appendChild(summaryLabel('bdi', label));
      const close = button(header, '×', () => void act('close'), { className: 'close' });
      close.setAttribute('aria-label', t('dismiss'));
      const question = element('p', t('socialSaveCardQuestion'));
      dialog.appendChild(question);

      const status = element('p');
      status.setAttribute('role', 'status');
      status.setAttribute('class', 'secondary retry');
      dialog.appendChild(status);

      const actions = element('div');
      actions.setAttribute('class', 'actions');
      button(actions, t('save'), () => void act('save'), { className: 'primary', needsVisibility: true, canActivate });
      button(actions, t('socialSignInNotNow'), () => void act('notNow'));
      button(actions, t('socialSignInNever'), () => void act('never'), { needsVisibility: true, canActivate });
      dialog.appendChild(actions);
      active = state;
      return shell.start();
    }

    function dismiss({ cardId, reason }) {
      if (active?.model.cardId !== cardId) return;
      if (reason === 'locked') active.announce('myPassLocked');
      else active.shell.close();
    }

    function dispose() {
      disposed = true;
      active?.shell.close();
    }

    return { show, dismiss, dispose, isOpen: () => active !== null };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = mypassSocialSaveSheet;
