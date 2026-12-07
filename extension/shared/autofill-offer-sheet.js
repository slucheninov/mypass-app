// The isolated controller renders summaries and sends only extension-owned selection handles.
var mypassAutofillOfferSheet = (function () {
  const { t } = typeof require === 'function' ? require('./i18n.js') : mypassI18n;
  const { mountPageSheet } = typeof require === 'function' ? require('./page-sheet.js') : mypassPageSheet;

  function createController({ document, send, now = Date.now }) {
    let active = null;
    let disposed = false;

    async function sendAction(model, action, selectionId) {
      try {
        return await send({
          type: 'autofillOfferAction', sheetId: model.sheetId, action,
          ...(selectionId === undefined ? {} : { selectionId })
        });
      } catch {
        return null;
      }
    }

    function show(model, beforeMount) {
      if (disposed || document.hidden || !model?.rows?.length
        || !Number.isFinite(model.deadlineMs) || now() >= model.deadlineMs) return false;
      if (active?.model.sheetId === model.sheetId) return active.shell.isLive();
      active?.shell.close();

      const dismiss = () => {
        shell.close();
        void sendAction(model, 'dismiss');
      };
      const shell = mountPageSheet({
        document, deadlineMs: model.deadlineMs, now, trackPanelOcclusion: true,
        onEscape: dismiss,
        onUnavailable: () => void sendAction(model, 'unavailable'),
        onClose(reason) {
          active = null;
          if (reason) void sendAction(model, 'unavailable');
        }
      });
      if (!shell) return false;
      const { dialog, heading, header, element, summaryLabel, button } = shell;
      heading.textContent = t('autofillOfferTitle', model.hostname);
      const close = button(header, '×', dismiss, { className: 'close' });
      close.setAttribute('aria-label', t('dismiss'));
      const body = element('div');
      dialog.appendChild(body);

      function rowLabels(row) {
        const labels = [row.title, row.username].filter((label) => label?.trim());
        return labels.length ? labels : [t('untitled')];
      }

      function summary(parent, labels) {
        const [title, username] = labels;
        parent.appendChild(summaryLabel('bdi', title));
        if (username) {
          const account = summaryLabel('bdi', username);
          account.setAttribute('class', 'secondary');
          parent.appendChild(account);
        }
      }

      function signIn(row) {
        shell.close();
        void sendAction(model, 'signIn', row.selectionId);
      }

      const rows = element('ul');
      for (const row of model.rows) {
        const item = element('li');
        const labels = rowLabels(row);
        if (model.rows.length === 1) {
          item.setAttribute('class', 'candidate');
          summary(item, labels);
        } else {
          const select = button(item, '', () => signIn(row), { className: 'candidate', needsVisibility: true });
          summary(select, labels);
          select.setAttribute('aria-label', labels.join(', '));
        }
        rows.appendChild(item);
      }
      body.appendChild(rows);
      const actions = element('div');
      actions.setAttribute('class', 'actions');
      if (model.rows.length === 1) {
        const [row] = model.rows;
        const label = t('autofillOfferSignIn');
        const primary = button(actions, label, () => signIn(row),
          { className: 'primary', needsVisibility: true });
        primary.setAttribute('aria-label', [label, ...rowLabels(row)].join(', '));
      }
      button(actions, t('autofillOfferNever'), async () => {
        // Keep only Close actionable while the profile storage write is pending.
        for (const control of shell.guardedButtons()) control.disabled = true;
        shell.clearGuardedButtons();
        const response = await sendAction(model, 'never');
        if (!shell.isLive()) return;
        if (response?.type === 'autofillOfferNeverSaved') {
          shell.close();
        } else {
          body.textContent = '';
          const status = element('p', t('autofillOfferNeverFailed'));
          status.setAttribute('role', 'status');
          body.appendChild(status);
        }
      }, { needsVisibility: true });
      body.appendChild(actions);
      active = { model, shell };
      return shell.start(beforeMount);
    }

    function dismiss({ sheetId }) {
      if (active?.model.sheetId === sheetId) active.shell.close();
    }

    function dispose() {
      disposed = true;
      active?.shell.close();
    }

    return { show, dismiss, dispose };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = mypassAutofillOfferSheet;
