// The save card offered after a checkout. It shares the page sheet's focus, visibility and
// lifetime rules. The page only ever receives the brand, the last four digits and MM/YY; the
// worker keeps the number and sends it to the app on Save.
var mypassCardSaveSheet = (function () {
  const { t } = typeof require === 'function' ? require('./i18n.js') : mypassI18n;
  const { mountPageSheet } = typeof require === 'function' ? require('./page-sheet.js') : mypassPageSheet;
  const ANNOUNCEMENT_MS = 1_000;

  function validModel(model) {
    return typeof model?.cardId === 'string' && model.cardId.length > 0 && model.cardId.length <= 64
      && typeof model.last4 === 'string' && /^\d{4}$/.test(model.last4)
      && (model.brand === null || (typeof model.brand === 'string' && model.brand.length <= 40 && !/\d/.test(model.brand)))
      && typeof model.expiry === 'string' && /^(?:(?:0[1-9]|1[0-2])\/\d{2})?$/.test(model.expiry)
      && Number.isFinite(model.deadlineMs);
  }

  function summaryText(model) {
    const name = model.brand || t('cardGeneric');
    return `${name} •••• ${model.last4}` + (model.expiry ? ` · ${model.expiry}` : '');
  }

  function createController({ document, send, now = Date.now }) {
    const view = document.defaultView;
    let active = null;
    let disposed = false;

    function show(model) {
      if (disposed || document.hidden || !validModel(model) || now() >= model.deadlineMs) return false;
      if (active?.model.cardId === model.cardId) return active.shell.isLive();
      active?.shell.close();

      const state = { model, terminal: false, receipted: false, announcementTimer: undefined };
      const canActivate = () => state.receipted && !state.terminal;

      async function noteVisible() {
        let reply;
        try {
          reply = await send({ type: 'cardSaveVisible', cardId: model.cardId });
        } catch {
          // A lost worker connection retires the card below.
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
        status.textContent = t(label);
        state.announcementTimer = view.setTimeout(() => shell.close(), ANNOUNCEMENT_MS);
      }
      state.announce = announce;

      async function act(action) {
        if (state.terminal) return;
        state.terminal = true;
        removeControls();
        if (action !== 'save' && action !== 'never') shell.close();

        let reply;
        try {
          reply = await send({ type: 'cardSaveAction', cardId: model.cardId, action });
        } catch {
          // The card closes if the worker can no longer service it.
        }
        if (active !== state || state.announcementTimer !== undefined || !shell.isLive()) return;
        if (action === 'save' && reply?.type === 'ok' && reply.outcome === 'saved') announce('cardSaveSaved');
        else if (action === 'save' && reply?.type === 'ok' && reply.outcome === 'alreadySaved') announce('cardSaveAlreadySaved');
        else if (action === 'save' && reply?.type === 'locked') announce('myPassLocked');
        else shell.close();
      }
      state.act = act;

      const shell = mountPageSheet({
        document, deadlineMs: model.deadlineMs, now,
        onFirstVisible: noteVisible,
        onEscape: () => void act('close'),
        onUnavailable: () => void act('unavailable'),
        onClose(reason) {
          if (active === state) active = null;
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
      heading.textContent = t('cardSaveTitle');
      const close = button(header, '×', () => void act('close'), { className: 'close' });
      close.setAttribute('aria-label', t('dismiss'));

      // CSS generated content: find-in-page cannot match the masked card.
      const summary = element('p');
      summary.appendChild(summaryLabel('bdi', summaryText(model)));
      dialog.appendChild(summary);

      const status = element('p');
      status.setAttribute('role', 'status');
      status.setAttribute('class', 'secondary retry');
      dialog.appendChild(status);

      const actions = element('div');
      actions.setAttribute('class', 'actions');
      button(actions, t('save'), () => void act('save'), { className: 'primary', needsVisibility: true, canActivate });
      button(actions, t('cardSaveNotNow'), () => void act('notNow'));
      button(actions, t('cardSaveNever'), () => void act('never'), { needsVisibility: true, canActivate });
      dialog.appendChild(actions);
      active = state;
      if (shell.start()) return true;
      if (active === state) active = null;
      return false;
    }

    function dismiss({ cardId, reason }) {
      if (active?.model.cardId !== cardId) return;
      if (reason === 'locked') active.announce('myPassLocked');
      else active.shell.close();
    }

    // A higher-priority sheet takes the page: report the card as preempted so the worker offers
    // it again after that sheet closes if it was never seen.
    function close() {
      if (!active) return;
      if (active.terminal) active.shell.close();
      else void active.act('preempted');
    }

    function isOpen() {
      return active !== null;
    }

    function dispose() {
      disposed = true;
      active?.shell.close();
    }

    return { show, dismiss, close, isOpen, dispose };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = mypassCardSaveSheet;
