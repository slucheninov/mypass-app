// The worker owns the ceremony. This isolated-world controller renders one approval at a time.
var mypassPasskeySheet = (function () {
  const { t } = typeof require === 'function' ? require('./i18n.js') : mypassI18n;
  const { choosePasskeyPanel, preferredMatch, createConfirmMessage } =
    typeof require === 'function' ? require('./passkey-approval.js') : mypassPasskeyApproval;
  const { mountPageSheet } = typeof require === 'function' ? require('./page-sheet.js') : mypassPageSheet;

  function createController({ document, send, now = Date.now }) {
    const view = document.defaultView;
    let active = null;
    let disposed = false;

    function close(state) {
      state?.shell.close();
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
    }

    function disableExpiredApproval(state) {
      if (now() <= state.model.approvalCutoffMs) return false;
      const { shell } = state;
      const moveFocus = shell.ownsFocus() && shell.isGuarded(shell.root.activeElement);
      for (const node of shell.guardedButtons()) node.disabled = true;
      shell.clearGuardedButtons();
      state.retryNote.textContent ||= t('passkeySheetApprovalExpired');
      if (moveFocus) state.closeButton.focus({ preventScroll: true });
      return true;
    }

    function cancel(state) {
      submit(state, { type: 'passkeyCancelUI', requestId: state.model.requestId });
    }

    function details({ element, summaryLabel }, parent, model, match, picker) {
      const list = element('dl');
      const rows = [
        [t('detailWebsite'), model.rpId || t('unknownWebsite')],
        [t('detailOrigin'), model.originUrl || t('unknownOrigin')]
      ];
      if (!picker) rows.unshift(
        [t('detailEntry'), match ? match.title : model.rpId, !!match],
        [t('detailAccount'), match?.username || t('notProvided'), !!match?.username]
      );
      for (const [label, value, isSummary] of rows) {
        list.appendChild(element('dt', label));
        list.appendChild(isSummary ? summaryLabel('dd', value) : element('dd', value));
      }
      parent.appendChild(list);
    }

    function render(state, panel, match) {
      const { model, shell, body, closeButton } = state;
      const { element, summaryLabel, heading, dialog } = shell;
      const button = (parent, label, action, options) => shell.button(parent, label, action, {
        ...options, canActivate: () => !disableExpiredApproval(state)
      });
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
      shell.clearGuardedButtons();
      body.textContent = '';
      if (!picker && !match) body.appendChild(element('p', t('passkeyNewEntryNote')));
      details(shell, body, model, match, picker);
      if (replace) body.appendChild(element('p', t('passkeyReplaceHelper')));

      const approve = (entryId) => submit(state, { type: 'passkeyGetApprove', requestId, entryId });
      const save = (entryId, replaceExisting = false) => submit(state, createConfirmMessage(requestId, entryId, replaceExisting));
      const actions = element('div');
      actions.setAttribute('class', 'actions');
      if (picker) {
        const list = element('ul');
        for (const candidate of matches) {
          const item = element('li');
          const select = button(item, '', () => {
            if (kind === 'get') {
              approve(candidate.id);
            } else {
              const targetPanel = choosePasskeyPanel({ ...model, preferredEntryId: candidate.id });
              render(state, targetPanel, candidate);
            }
          }, { className: 'candidate', needsVisibility: true });
          select.appendChild(summaryLabel('bdi', candidate.title));
          if (candidate.username) {
            const account = summaryLabel('bdi', candidate.username);
            account.setAttribute('class', 'secondary');
            select.appendChild(account);
          }
          if (candidate.hasPasskey) {
            const badge = element('span', t('passkeyBadge'));
            badge.setAttribute('class', 'secondary');
            select.appendChild(badge);
          }
          select.setAttribute('aria-label', [candidate.title, candidate.username,
            candidate.hasPasskey && t('passkeyBadge')].filter(Boolean).join(', '));
          list.appendChild(item);
        }
        body.appendChild(list);
        if (state.preferred) {
          button(actions, t('back'), () => render(state, state.initialPanel, state.preferred));
        }
      } else if (kind === 'create' && matches.length > 1) {
        button(actions, t('chooseEntry'), () => render(state, 'passkey-picker'), { needsVisibility: true });
      }
      if (kind === 'create' && (picker || match)) {
        button(actions, t('passkeySaveAsNewEntry'), () => save(null), { needsVisibility: true });
      }
      button(actions, t('cancel'), () => cancel(state));
      if (!picker && kind === 'get') {
        button(actions, t('approve'), () => approve(match.id), { className: 'primary', needsVisibility: true });
      } else if (!picker) {
        button(actions, t(replace ? 'replace' : 'save'), () => save(match?.id, replace),
          { className: replace ? 'danger' : 'primary', needsVisibility: true });
      }
      body.appendChild(actions);
      disableExpiredApproval(state);
      if (dialog.isConnected) {
        dialog.scrollTop = 0;
        closeButton.focus({ preventScroll: true });
      }
    }

    function onKeyDown(state, event) {
      const { shell } = state;
      if (event.key !== 'Tab' || event.isTrusted !== true || !shell.isLive() || !shell.ownsFocus()) return;
      const buttons = Array.from(shell.dialog.querySelectorAll('button')).filter((node) => !node.disabled);
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      const focused = shell.root.activeElement;
      const atBoundary = focused === shell.dialog || focused === (event.shiftKey ? first : last);
      if (atBoundary) {
        event.preventDefault();
        event.stopPropagation();
        (event.shiftKey ? last : first).focus();
      }
    }

    function show(model, beforeMount) {
      if (disposed || !Array.isArray(model?.matches)
        || !Number.isFinite(model.approvalCutoffMs) || !Number.isFinite(model.deadlineMs)
        || model.approvalCutoffMs >= model.deadlineMs || now() >= model.deadlineMs) return false;
      const panel = choosePasskeyPanel(model);
      if (!panel) return false;
      // Re-showing the same request and sheet is idempotent by design.
      if (active?.model.requestId === model.requestId && active.model.sheetId === model.sheetId) {
        return active.shell.isLive();
      }
      close(active);
      const state = { model, initialPanel: panel, preferred: preferredMatch(model) };
      const shell = mountPageSheet({
        document, deadlineMs: model.deadlineMs, now, focusPolicy: 'dialog',
        onUnavailable: () => notifyUnavailable(state),
        onEscape: () => cancel(state),
        onClose() {
          active = null;
          view.clearTimeout(state.approvalTimer);
        }
      });
      if (!shell) return false;
      const { dialog, element, header } = shell;
      dialog.setAttribute('tabindex', '-1');
      const retryNote = element('p');
      retryNote.setAttribute('role', 'status');
      retryNote.setAttribute('class', 'secondary retry');
      const body = element('div');
      dialog.appendChild(retryNote);
      dialog.appendChild(body);
      const closeButton = shell.button(header, '×', () => cancel(state), { className: 'close' });
      closeButton.setAttribute('aria-label', t('cancel'));
      Object.assign(state, { shell, retryNote, body, closeButton });
      dialog.addEventListener('pointerdown', (event) => {
        if (event.isTrusted === true && shell.isLive()) dialog.focus({ preventScroll: true });
      });
      dialog.addEventListener('keydown', (event) => onKeyDown(state, event));
      render(state, panel, state.preferred || model.matches?.[0]);

      active = state;
      state.approvalTimer = view.setTimeout(() => {
        if (shell.isLive()) disableExpiredApproval(state);
      }, Math.max(0, model.approvalCutoffMs - now() + 1));
      if (!shell.start(beforeMount)) return false;
      closeButton.focus({ preventScroll: true });
      return shell.isLive();
    }

    function dismiss({ requestId, sheetId }) {
      if (active?.model.requestId === requestId && active.model.sheetId === sheetId) close(active);
    }

    function dispose() {
      disposed = true;
      close(active);
    }

    return { show, dismiss, dispose, isOpen: () => active?.shell.isLive() === true };
  }

  return { createController };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassPasskeySheet;
}
