// Password and vault state stay in the worker. The sheet only presents the submitted identity
// and sends the user's choice through the same proposal path as the toolbar popup.
var mypassLoginSaveSheet = (function () {
  const { t } = typeof require === 'function' ? require('./i18n.js') : mypassI18n;
  const { mountPageSheet } = typeof require === 'function' ? require('./page-sheet.js') : mypassPageSheet;

  function createController({ document, send, now = Date.now }) {
    let active = null;

    function show(model) {
      if (document.hidden || typeof model?.sheetId !== 'string' || !model.sheetId
        || !['save', 'update'].includes(model.operation) || typeof model.username !== 'string'
        || typeof model.host !== 'string' || !model.host || !Number.isFinite(model.deadlineMs)
        || now() >= model.deadlineMs || active) return false;

      const act = (action) => {
        if (active?.id !== model.sheetId) return;
        shell.close();
        void Promise.resolve(send({ type: 'loginSaveSheetAction', sheetId: model.sheetId, action }))
          .catch(() => {});
      };
      const shell = mountPageSheet({
        document, deadlineMs: model.deadlineMs, now,
        onEscape: () => act('dismiss'),
        onUnavailable: () => {},
        onClose: () => { active = null; },
      });
      if (!shell) return false;

      const { dialog, heading, header, element, summaryLabel, button } = shell;
      const update = model.operation === 'update';
      dialog.appendChild(heading);
      header.appendChild(element('strong', t('extName')));
      heading.textContent = t(update ? 'promptUpdatePassword' : 'promptSavePassword');
      const close = button(header, '×', () => act('dismiss'), { className: 'close' });
      close.setAttribute('aria-label', t('close'));

      const summary = element('dl');
      function describe(label, value) {
        const description = element('dd');
        description.style.overflowWrap = 'anywhere';
        description.appendChild(summaryLabel('bdi', value));
        summary.appendChild(element('dt', t(label)));
        summary.appendChild(description);
      }
      describe('promptSite', model.host);
      if (model.username) describe('username', model.username);
      dialog.appendChild(summary);

      const actions = element('div');
      actions.setAttribute('class', 'actions');
      button(actions, t(update ? 'updatePassword' : 'loginSavePassword'), () => act('save'),
        { className: 'primary', needsVisibility: true });
      button(actions, t('notNow'), () => act('dismiss'));
      button(actions, t('promptNeverSaveSite'), () => act('never'), { needsVisibility: true });
      dialog.appendChild(actions);
      active = { id: model.sheetId, shell };
      return shell.start();
    }

    function close(id) {
      if (active && (id === undefined || active.id === id)) active.shell.close();
    }

    return { show, close, isOpen: () => active !== null };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = mypassLoginSaveSheet;
