const assert = require('node:assert/strict');
const test = require('node:test');
const { parseHtml } = require('./miniDom.js');
const { t } = require('../shared/i18n.js');
const { createController } = require('../shared/passkey-sheet.js');

const preferred = { id: 'private-entry-a', title: '<img src=x onerror=alert(1)>', username: 'alex@private.example', hasPasskey: false };
const other = { id: 'private-entry-b', title: 'Personal', username: 'pat@private.example', hasPasskey: true };
const ceremony = {
  kind: 'get',
  requestId: 41,
  sheetId: 'sheet-a',
  originUrl: 'https://login.example.com',
  rpId: 'example.com',
  matches: [preferred],
  deadlineMs: 1000
};

function event(type, fields = {}) {
  return {
    type,
    bubbles: true,
    isTrusted: true,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    ...fields
  };
}

function harness() {
  const document = parseHtml('<html><body><button id="prior">Prior</button><button id="outside">Outside</button></body></html>');
  const createElement = document.createElement.bind(document);
  const prior = document.getElementById('prior');
  const outside = document.getElementById('outside');
  let host;
  let shadow;
  let focused = true;
  document.hasFocus = () => focused;
  // miniDom exposes every shadow root and does not retarget focus. Model those browser
  // boundaries here while keeping the actual render tree and action listeners under test.
  document.createElement = (tag) => {
    const element = createElement(tag);
    const attachShadow = element.attachShadow.bind(element);
    const focus = element.focus.bind(element);
    element.attachShadow = ({ mode }) => {
      host = element;
      shadow = attachShadow();
      if (mode === 'closed') host.shadowRoot = null;
      return shadow;
    };
    element.focus = () => {
      if (shadow?.contains(element)) {
        document.activeElement = host;
        shadow.activeElement = element;
      } else {
        focus();
        if (shadow) shadow.activeElement = null;
      }
    };
    return element;
  };
  const windowEvents = createElement('window');
  const timers = new Map();
  let nextTimer = 0;
  let time = 0;
  Object.assign(document.defaultView, {
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    CSSStyleSheet: class { replaceSync() {} },
    setTimeout(fn, delay) {
      const id = ++nextTimer;
      timers.set(id, { fn, at: time + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); }
  });
  const sent = [];
  const controller = createController({
    document,
    now: () => time,
    send(message) { sent.push(message); return Promise.resolve({ type: 'ok' }); }
  });
  prior.focus();
  function button(label, candidate) {
    const found = shadow.querySelectorAll('button').find((node) => candidate
      ? node.textContent.includes(label)
      : node.textContent === t(label));
    assert.ok(found, `expected button: ${label}`);
    return found;
  }
  return {
    controller, document, prior, outside, sent,
    get host() { return host; },
    get shadow() { return shadow; },
    get close() { return shadow.querySelector(`button[aria-label="${t('cancel')}"]`); },
    elapsed(ms, runTimers = true) {
      time += ms;
      if (!runTimers) return;
      for (const [id, timer] of timers) {
        if (timer.at > time) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    blurWindow() { focused = false; },
    get pendingTimers() { return timers.size; },
    exit(isTrusted = true) { windowEvents.dispatchEvent(event('pagehide', { isTrusted })); },
    button
  };
}

function click(element, isTrusted = true) {
  element.dispatchEvent(event('click', { isTrusted }));
}

function key(element, value, fields) {
  const press = event('keydown', { key: value, ...fields });
  element.dispatchEvent(press);
  return press;
}

function expectAction(h, type, fields) {
  assert.deepEqual(h.sent, [{ type, requestId: ceremony.requestId, sheetId: ceremony.sheetId, ...fields }]);
  assert.equal(h.host.isConnected, false);
}

test('sheet_renders_get_create_and_trusted_cancel', () => {
  const single = harness();
  assert.equal(single.controller.show(ceremony), true, 'show renders a valid ceremony');
  const { host, shadow } = single;
  assert.equal(host.shadowRoot, null);
  const dialog = shadow.querySelector('[role="dialog"]');
  assert.ok(dialog.querySelector('#' + dialog.getAttribute('aria-labelledby')));
  assert.equal(shadow.activeElement, single.close);
  assert.deepEqual(dialog.querySelectorAll('dt').map((node) => node.textContent),
    ['detailEntry', 'detailAccount', 'detailWebsite', 'detailOrigin'].map((label) => t(label)));
  assert.deepEqual(dialog.querySelectorAll('dd').map((node) => node.textContent),
    [preferred.title, preferred.username, ceremony.rpId, ceremony.originUrl]);
  assert.equal(dialog.querySelector('img'), null, 'markup-like titles remain text');
  const exposed = [...host.attrs.values(), single.document.documentElement.textContent].join(' ');
  for (const value of [preferred.title, preferred.username, preferred.id, ceremony.sheetId, ceremony.originUrl, ceremony.rpId]) {
    assert.ok(!exposed.includes(value));
  }

  const approve = single.button('approve');
  click(approve);
  single.elapsed(399);
  click(approve);
  assert.deepEqual(single.sent, [], 'trusted clicks during the guard cannot approve');
  single.elapsed(1);
  assert.equal(key(single.close, 'Tab', { isTrusted: false, shiftKey: true }).defaultPrevented, undefined);
  assert.equal(key(single.close, 'Tab', { shiftKey: true }).defaultPrevented, true);
  assert.equal(shadow.activeElement, single.button('cancel'));
  assert.equal(key(shadow.activeElement, 'Tab').defaultPrevented, true);
  assert.equal(shadow.activeElement, single.close);
  click(approve, false);
  click(single.close, false);
  key(single.close, 'Escape', { isTrusted: false });
  single.outside.focus();
  key(single.close, 'Escape');
  const sentAfterSyntheticEvents = single.sent.slice();
  assert.deepEqual(sentAfterSyntheticEvents, []);
  assert.equal(host.isConnected, true);
  single.close.focus();
  click(approve);
  click(approve);
  expectAction(single, 'passkeyGetApprove', { entryId: preferred.id });
  assert.equal(single.document.activeElement, single.prior);

  const picker = harness();
  assert.equal(picker.controller.show({ ...ceremony, matches: [preferred, other] }), true);
  assert.ok(picker.shadow.textContent.includes(ceremony.rpId));
  assert.ok(picker.shadow.textContent.includes(ceremony.originUrl));
  assert.ok(!picker.shadow.querySelectorAll('button').some((node) => node.textContent === t('passkeySaveAsNewEntry')));
  click(picker.button(other.title, true));
  assert.deepEqual(picker.sent, [], 'a get picker row also approves and needs the guard');
  picker.elapsed(400);
  click(picker.button(other.title, true));
  expectAction(picker, 'passkeyGetApprove', { entryId: other.id });

  const create = { ...ceremony, kind: 'create', matches: [preferred, other], preferredEntryId: preferred.id };
  const save = harness();
  assert.equal(save.controller.show(create), true);
  assert.ok(save.shadow.textContent.includes(preferred.username));
  click(save.button('save'));
  assert.deepEqual(save.sent, []);
  save.elapsed(400);
  click(save.button('save'));
  expectAction(save, 'passkeyCreateConfirm', { entryId: preferred.id, replace: false });

  const replace = harness();
  assert.equal(replace.controller.show(create), true);
  const staleSave = replace.button('save');
  click(replace.button('chooseEntry'), false);
  assert.equal(replace.button('save'), staleSave);
  click(replace.button('chooseEntry'));
  click(staleSave);
  click(replace.button('back'));
  assert.ok(replace.button('save'));
  click(replace.button('chooseEntry'));
  click(replace.button(other.title, true));
  assert.deepEqual(replace.sent, [], 'choosing a replacement target does not submit consent');
  assert.ok(replace.shadow.textContent.includes(t('passkeyReplaceHelper')));
  click(replace.button('replace'), false);
  assert.deepEqual(replace.sent, []);
  click(replace.button('replace'));
  assert.deepEqual(replace.sent, []);
  replace.elapsed(400);
  click(replace.button('replace'));
  expectAction(replace, 'passkeyCreateConfirm', { entryId: other.id, replace: true });

  const explicitNew = harness();
  assert.equal(explicitNew.controller.show({ ...create, preferredEntryId: other.id }), true);
  assert.ok(explicitNew.button('replace'));
  click(explicitNew.button('chooseEntry'));
  click(explicitNew.button('back'));
  assert.ok(explicitNew.button('replace'));
  explicitNew.elapsed(400);
  click(explicitNew.button('passkeySaveAsNewEntry'));
  expectAction(explicitNew, 'passkeyCreateConfirm', { entryId: null, replace: false });

  const createPicker = harness();
  assert.equal(createPicker.controller.show({ ...create, preferredEntryId: undefined }), true);
  assert.equal(createPicker.shadow.querySelector('h2').textContent, t('chooseEntry'));
  assert.ok(!createPicker.shadow.querySelectorAll('button').some((node) => node.textContent === t('back')));
  createPicker.elapsed(400);
  click(createPicker.button('passkeySaveAsNewEntry'));
  expectAction(createPicker, 'passkeyCreateConfirm', { entryId: null, replace: false });

  const noMatches = harness();
  assert.equal(noMatches.controller.show({ ...create, matches: [] }), true);
  noMatches.elapsed(400);
  click(noMatches.button('save'));
  expectAction(noMatches, 'passkeyCreateConfirm', { entryId: null, replace: false });

  const escape = harness();
  assert.equal(escape.controller.show(ceremony), true);
  const escapeDialog = escape.shadow.querySelector('[role="dialog"]');
  const heading = escapeDialog.querySelector('h2');
  escape.outside.focus();
  heading.dispatchEvent(event('pointerdown', { isTrusted: false }));
  assert.equal(escape.document.activeElement, escape.outside);
  heading.dispatchEvent(event('pointerdown'));
  assert.equal(escapeDialog.getAttribute('tabindex'), '-1');
  assert.equal(escape.shadow.activeElement, escapeDialog);
  assert.equal(key(escapeDialog, 'Tab', { shiftKey: true }).defaultPrevented, true);
  assert.equal(escape.shadow.activeElement, escape.button('cancel'));
  heading.dispatchEvent(event('pointerdown'));
  assert.equal(key(escapeDialog, 'Escape').defaultPrevented, true);
  expectAction(escape, 'passkeyCancelUI');

  const close = harness();
  assert.equal(close.controller.show(ceremony), true);
  click(close.close);
  expectAction(close, 'passkeyCancelUI');
});

test('sheet_teardown_is_ceremony_scoped', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true, 'the first ceremony owns the sheet');
  const firstHost = h.host;
  const staleApprove = h.button('approve');
  const second = { ...ceremony, requestId: 42, sheetId: 'sheet-b', deadlineMs: 2000 };
  h.elapsed(500);
  assert.equal(h.controller.show(second), true);
  assert.equal(firstHost.isConnected, false);
  assert.equal(h.pendingTimers, 1);
  h.controller.dismiss(ceremony);
  h.controller.dismiss({ requestId: second.requestId, sheetId: ceremony.sheetId });
  h.controller.dismiss({ requestId: ceremony.requestId, sheetId: second.sheetId });
  click(staleApprove);
  h.elapsed(500);
  assert.equal(h.host.isConnected, true);
  assert.deepEqual(h.sent, []);
  h.outside.focus();
  const expiredApprove = h.button('approve');
  h.elapsed(1000);
  click(expiredApprove);
  assert.equal(h.host.isConnected, false);
  assert.equal(h.document.activeElement, h.outside);
  assert.deepEqual(h.sent, []);
  assert.equal(h.controller.show(second), false, 'expired models never render');

  const third = { ...ceremony, requestId: 43, sheetId: 'sheet-c', deadlineMs: 3000 };
  assert.equal(h.controller.show(third), true);
  h.controller.dismiss(third);
  assert.equal(h.host.isConnected, false);
  assert.equal(h.pendingTimers, 0);
  assert.equal(h.document.activeElement, h.outside);
  assert.equal(h.controller.show(third), true);
  h.exit(false);
  assert.equal(h.host.isConnected, true);
  h.exit();
  assert.equal(h.host.isConnected, false);
  assert.equal(h.pendingTimers, 0);
  assert.equal(h.controller.show(third), true);
  h.controller.dispose();
  h.controller.dispose();
  assert.equal(h.host.isConnected, false);
  assert.equal(h.pendingTimers, 0);
  assert.equal(h.controller.show(third), false);
  assert.deepEqual(h.sent, []);

  const timerDelayed = harness();
  assert.equal(timerDelayed.controller.show(ceremony), true);
  timerDelayed.elapsed(ceremony.deadlineMs, false);
  click(timerDelayed.button('approve'));
  assert.equal(timerDelayed.host.isConnected, false);
  assert.deepEqual(timerDelayed.sent, []);

  const detachedFocus = harness();
  assert.equal(detachedFocus.controller.show(ceremony), true);
  detachedFocus.prior.remove();
  detachedFocus.controller.dismiss(ceremony);
  assert.notEqual(detachedFocus.document.activeElement, detachedFocus.prior);

  const blurred = harness();
  assert.equal(blurred.controller.show(ceremony), true);
  blurred.blurWindow();
  blurred.controller.dismiss(ceremony);
  assert.notEqual(blurred.document.activeElement, blurred.prior);
});
