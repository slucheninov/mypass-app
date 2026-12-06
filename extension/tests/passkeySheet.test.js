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
  approvalCutoffMs: 2500,
  deadlineMs: 3000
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

function harness({ visibility = true, supported = true, tracksVisibility = true } = {}) {
  const document = parseHtml('<html><body><button id="prior">Prior</button><button id="outside">Outside</button></body></html>');
  const createElement = document.createElement.bind(document);
  const prior = document.getElementById('prior');
  const outside = document.getElementById('outside');
  let host;
  let shadow;
  let focused = true;
  document.hasFocus = () => focused;
  document.hidden = false;
  document.removeEventListener = (type, listener) => {
    document.listeners[type] = (document.listeners[type] || []).filter((fn) => fn !== listener);
  };
  // miniDom exposes every shadow root and does not retarget focus. Model those browser
  // boundaries here while keeping the actual render tree and action listeners under test.
  document.createElement = (tag) => {
    const element = createElement(tag);
    const attachShadow = element.attachShadow.bind(element);
    const focus = element.focus.bind(element);
    element.getBoundingClientRect = () => ({ x: 20, y: 40, width: 100, height: 32 });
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
  const frames = new Map();
  let nextTimer = 0;
  let nextFrame = 0;
  let time = 0;
  const observers = [];
  class FakeObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.trackVisibility = tracksVisibility && options.trackVisibility;
      this.targets = new Set();
      this.queued = [];
      observers.push(this);
    }
    observe(target) {
      this.targets.add(target);
      this.queued.push({ target, isVisible: visibility });
    }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    takeRecords() { return this.queued.splice(0); }
  }
  if (supported) document.defaultView.IntersectionObserverEntry = class { get isVisible() { return true; } };
  Object.assign(document.defaultView, {
    IntersectionObserver: FakeObserver,
    performance: { now: () => time },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    CSSStyleSheet: class { replaceSync(cssText) { this.cssText = cssText; } },
    setTimeout(fn, delay) {
      const id = ++nextTimer;
      timers.set(id, { fn, at: time + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) {
      const id = ++nextFrame;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) { frames.delete(id); }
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
  function frame() {
    for (const id of [...frames.keys()]) {
      const fn = frames.get(id);
      frames.delete(id);
      fn?.(time);
    }
  }
  return {
    controller, document, prior, outside, sent,
    get host() { return host; },
    get shadow() { return shadow; },
    get close() { return shadow.querySelector(`button[aria-label="${t('cancel')}"]`); },
    elapsed(ms, { runTimers = true, runFrames = true } = {}) {
      for (const observer of observers) observer.callback(observer.takeRecords());
      const end = time + ms;
      while (runFrames && !document.hidden && time < end) {
        time = Math.min(time + 16, end);
        frame();
      }
      time = end;
      if (!runTimers) return;
      for (const [id, timer] of timers) {
        if (timer.at > time) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    observers,
    visibility(target, isVisible, queued = false) {
      const observer = observers.find((item) => item.targets.has(target));
      assert.ok(observer, 'the element is observed');
      const entry = { target, isVisible };
      if (queued) observer.queued.push(entry);
      else observer.callback([entry]);
    },
    blurWindow() { focused = false; },
    get pendingTimers() { return timers.size; },
    get pendingFrames() { return frames.size; },
    frame,
    cancelFrames() { frames.clear(); },
    setHidden(hidden) {
      document.hidden = hidden;
      document.documentElement.dispatchEvent(event('visibilitychange', { target: document }));
    },
    exit(isTrusted = true) { windowEvents.dispatchEvent(event('pagehide', { isTrusted })); },
    windowEvent(type) { windowEvents.dispatchEvent(event(type)); },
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

test('sheet_floats_at_top_right_and_enters_using_only_translation', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  const [{ cssText }] = h.shadow.adoptedStyleSheets;
  const [, card] = cssText.match(/section\s*\{([^}]*)\}/);
  assert.match(card, /\btop: 16px;/);
  assert.match(card, /\bright: 16px;/);
  assert.match(card, /\bwidth: 360px;/);
  assert.match(card, /\bmax-width: calc\(100vw - 32px\);/);
  assert.match(card, /\bmax-height: calc\(100vh - 32px\);/);
  assert.match(card, /\boverflow-y: auto;/);
  assert.match(card, /\bborder-radius: 14px;/);
  assert.match(card, /\bborder: 1px solid var\(--border\);/);
  assert.match(card, /\bbox-shadow:/);
  assert.doesNotMatch(card, /^\s*(?:inset|bottom|height|transform|scale|opacity|filter|backdrop-filter):/m);
  assert.match(card, /\banimation: enter 180ms ease-out;/);
  const [, from, to] = cssText.match(/@keyframes enter\s*\{\s*from\s*\{([^}]*)\}\s*to\s*\{([^}]*)\}\s*\}/);
  assert.equal(from.trim(), 'transform: translateX(calc(100% + 16px));');
  assert.equal(to.trim(), 'transform: translateX(0);');
});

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
  single.elapsed(499);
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
  picker.elapsed(500);
  click(picker.button(other.title, true));
  expectAction(picker, 'passkeyGetApprove', { entryId: other.id });

  const create = { ...ceremony, kind: 'create', matches: [preferred, other], preferredEntryId: preferred.id };
  const save = harness();
  assert.equal(save.controller.show(create), true);
  assert.ok(save.shadow.textContent.includes(preferred.username));
  click(save.button('save'));
  assert.deepEqual(save.sent, []);
  save.elapsed(500);
  click(save.button('save'));
  expectAction(save, 'passkeyCreateConfirm', { entryId: preferred.id, replace: false });

  const replace = harness();
  assert.equal(replace.controller.show(create), true);
  const staleSave = replace.button('save');
  click(replace.button('chooseEntry'), false);
  assert.equal(replace.button('save'), staleSave);
  replace.elapsed(500);
  click(replace.button('chooseEntry'));
  click(staleSave);
  click(replace.button('back'));
  assert.ok(replace.button('save'));
  replace.elapsed(500);
  click(replace.button('chooseEntry'));
  replace.elapsed(500);
  click(replace.button(other.title, true));
  assert.deepEqual(replace.sent, [], 'choosing a replacement target does not submit consent');
  assert.ok(replace.shadow.textContent.includes(t('passkeyReplaceHelper')));
  click(replace.button('replace'), false);
  assert.deepEqual(replace.sent, []);
  click(replace.button('replace'));
  assert.deepEqual(replace.sent, []);
  replace.elapsed(500);
  click(replace.button('replace'));
  expectAction(replace, 'passkeyCreateConfirm', { entryId: other.id, replace: true });

  const explicitNew = harness();
  assert.equal(explicitNew.controller.show({ ...create, preferredEntryId: other.id }), true);
  assert.ok(explicitNew.button('replace'));
  explicitNew.elapsed(500);
  click(explicitNew.button('chooseEntry'));
  click(explicitNew.button('back'));
  assert.ok(explicitNew.button('replace'));
  explicitNew.elapsed(500);
  click(explicitNew.button('passkeySaveAsNewEntry'));
  expectAction(explicitNew, 'passkeyCreateConfirm', { entryId: null, replace: false });

  const createPicker = harness();
  assert.equal(createPicker.controller.show({ ...create, preferredEntryId: undefined }), true);
  assert.equal(createPicker.shadow.querySelector('h2').textContent, t('chooseEntry'));
  assert.ok(!createPicker.shadow.querySelectorAll('button').some((node) => node.textContent === t('back')));
  createPicker.elapsed(500);
  click(createPicker.button('passkeySaveAsNewEntry'));
  expectAction(createPicker, 'passkeyCreateConfirm', { entryId: null, replace: false });

  const noMatches = harness();
  assert.equal(noMatches.controller.show({ ...create, matches: [] }), true);
  noMatches.elapsed(500);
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
  const second = { ...ceremony, requestId: 42, sheetId: 'sheet-b', approvalCutoffMs: 1900, deadlineMs: 2000 };
  h.elapsed(500);
  assert.equal(h.controller.show(second), true);
  assert.equal(firstHost.isConnected, false);
  assert.equal(h.pendingTimers, 3);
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
  h.elapsed(0);
  assert.equal(h.pendingFrames, 1);
  h.controller.dispose();
  h.controller.dispose();
  assert.equal(h.host.isConnected, false);
  assert.equal(h.pendingTimers, 0);
  assert.equal(h.pendingFrames, 0);
  assert.equal(h.controller.show(third), false);
  assert.deepEqual(h.sent, []);

  const timerDelayed = harness();
  assert.equal(timerDelayed.controller.show(ceremony), true);
  timerDelayed.elapsed(ceremony.deadlineMs, { runTimers: false });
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

test('visibility must be continuous on the activated button and queued occlusion wins', () => {
  const h = harness({ visibility: false });
  assert.equal(h.controller.show(ceremony), true);
  assert.deepEqual(h.observers[0].options, { trackVisibility: true, delay: 100 });
  const approve = h.button('approve');
  const panel = h.shadow.querySelector('section');
  h.elapsed(600);
  h.visibility(panel, true);
  assert.equal(h.pendingFrames, 0, 'a visible panel alone does not start geometry sampling');
  click(approve);
  assert.deepEqual(h.sent, [], 'a covered button cannot approve even after the initial guard');

  h.visibility(approve, true);
  assert.equal(h.pendingFrames, 1);
  h.elapsed(499);
  approve.focus();
  approve.dispatchEvent(event('click', { detail: 0 }));
  assert.deepEqual(h.sent, [], 'keyboard-generated clicks have the same guard');
  h.visibility(approve, false, true);
  h.elapsed(1);
  assert.equal(h.pendingFrames, 0, 'occlusion stops sampling when the last clock clears');
  h.visibility(approve, true);
  assert.equal(h.pendingFrames, 1);
  h.elapsed(499);
  click(approve);
  assert.deepEqual(h.sent, [], 'occlusion restarted the 500 ms clock');
  h.elapsed(1);
  h.visibility(approve, false, true);
  click(approve);
  assert.deepEqual(h.sent, [], 'a queued occlusion invalidates a trusted click');

  h.visibility(approve, true);
  h.elapsed(500);
  approve.dispatchEvent(event('click', { detail: 0 }));
  expectAction(h, 'passkeyGetApprove', { entryId: preferred.id });
  assert.equal(h.observers[0].targets.size, 0, 'closing disarms visibility tracking');
  assert.equal(h.pendingFrames, 0, 'closing cancels geometry sampling');
});

test('moving a visible approval button restarts its 500 ms guard', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  const approve = h.button('approve');
  h.elapsed(600);
  approve.getBoundingClientRect = () => ({ x: 220, y: 40, width: 100, height: 32 });
  click(approve);
  assert.deepEqual(h.sent, [], 'a visible button at a new position cannot approve immediately');
  h.elapsed(499);
  click(approve);
  assert.deepEqual(h.sent, [], 'the new position needs the full guard');
  h.elapsed(1);
  click(approve);
  expectAction(h, 'passkeyGetApprove', { entryId: preferred.id });
});

test('resizing the sheet host invalidates approval even if the button rect is unchanged', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  h.elapsed(600);
  h.host.getBoundingClientRect = () => ({ x: 20, y: 40, width: 120, height: 32 });
  click(h.button('approve'));
  assert.deepEqual(h.sent, []);
});

test('a visible sample that detects a resized button restarts its guard', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  const approve = h.button('approve');
  h.elapsed(600);
  approve.getBoundingClientRect = () => ({ x: 20, y: 40, width: 110, height: 32 });
  h.visibility(approve, true);
  h.elapsed(499);
  click(approve);
  assert.deepEqual(h.sent, []);
  h.elapsed(1);
  click(approve);
  expectAction(h, 'passkeyGetApprove', { entryId: preferred.id });
});

test('viewport and sheet scroll samples catch movement between clicks', () => {
  for (const type of ['resize', 'scroll', 'sheet scroll']) {
    const h = harness();
    assert.equal(h.controller.show(ceremony), true);
    const approve = h.button('approve');
    const originalRect = approve.getBoundingClientRect;
    h.elapsed(600);
    approve.getBoundingClientRect = () => ({ x: 20, y: 90, width: 100, height: 32 });
    if (type === 'sheet scroll') h.shadow.querySelector('section').dispatchEvent(event('scroll'));
    else h.windowEvent(type);
    approve.getBoundingClientRect = originalRect;
    click(approve);
    assert.deepEqual(h.sent, [], `movement detected on ${type} resets the clock`);
  }
});

test('a frame detects sheet movement that is reversed before clicking', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  const approve = h.button('approve');
  const originalButtonRect = approve.getBoundingClientRect;
  const originalHostRect = h.host.getBoundingClientRect;
  h.elapsed(600);

  // Model a translated document root with no visibility, resize or scroll notification.
  approve.getBoundingClientRect = () => ({ ...originalButtonRect(), x: 420, y: 340 });
  h.host.getBoundingClientRect = () => ({ ...originalHostRect(), x: 420, y: 340 });
  h.elapsed(16);
  approve.getBoundingClientRect = originalButtonRect;
  h.host.getBoundingClientRect = originalHostRect;

  click(approve);
  assert.deepEqual(h.sent, [], 'returning to the original position needs a fresh guard');
  h.elapsed(499);
  click(approve);
  assert.deepEqual(h.sent, []);
  h.elapsed(1);
  click(approve);
  expectAction(h, 'passkeyGetApprove', { entryId: preferred.id });
});

test('a stopped frame loop refuses approval and resumes the full guard', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  const approve = h.button('approve');
  const originalRect = approve.getBoundingClientRect;
  h.elapsed(500);
  h.cancelFrames();

  approve.getBoundingClientRect = () => ({ ...originalRect(), x: 420 });
  h.elapsed(250);
  approve.getBoundingClientRect = originalRect;
  h.elapsed(250);
  click(approve);
  assert.deepEqual(h.sent, [], 'approval requires recent frame sampling');

  h.elapsed(499);
  click(approve);
  assert.deepEqual(h.sent, [], 'recovery starts a fresh guard');
  h.elapsed(1);
  click(approve);
  expectAction(h, 'passkeyGetApprove', { entryId: preferred.id });
});

test('a frame after a sampling gap restarts an otherwise mature guard', () => {
  for (const sampledMs of [0, 500]) {
    const h = harness();
    assert.equal(h.controller.show(ceremony), true);
    const approve = h.button('approve');
    h.elapsed(sampledMs);
    h.elapsed(501, { runFrames: false });
    h.frame();
    click(approve);
    assert.deepEqual(h.sent, [], 'a fresh frame cannot validate the unsampled interval');

    h.elapsed(499);
    click(approve);
    assert.deepEqual(h.sent, []);
    h.elapsed(1);
    click(approve);
    expectAction(h, 'passkeyGetApprove', { entryId: preferred.id });
  }
});

test('returning to a visible tab requires a fresh guard even after a brief transition', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  const approve = h.button('approve');
  h.elapsed(500);
  h.setHidden(true);
  h.elapsed(50);
  h.setHidden(false);
  h.elapsed(499);
  click(approve);
  assert.deepEqual(h.sent, [], 'the guard starts again when the tab becomes visible');
  h.elapsed(1);
  click(approve);
  expectAction(h, 'passkeyGetApprove', { entryId: preferred.id });
});

test('unsupported visibility declines show and a covered sheet requests fallback on deadline', () => {
  for (const options of [{ supported: false }, { tracksVisibility: false }]) {
    const h = harness(options);
    assert.equal(h.controller.show(ceremony), false, 'a negative show ACK requests worker fallback');
    assert.equal(h.host?.isConnected ?? false, false);
    assert.deepEqual(h.sent, []);
  }

  const h = harness({ visibility: false });
  assert.equal(h.controller.show(ceremony), true);
  h.elapsed(1499);
  assert.deepEqual(h.sent, []);
  h.elapsed(1);
  expectAction(h, 'passkeySheetUnavailable');

  const cancel = harness({ visibility: false });
  assert.equal(cancel.controller.show(ceremony), true);
  click(cancel.button('cancel'));
  cancel.elapsed(1500);
  expectAction(cancel, 'passkeyCancelUI');
});

test('detachment detected before the visibility timeout requests fallback only for an unseen sheet', () => {
  for (const visibility of [false, true]) {
    const h = harness({ visibility });
    assert.equal(h.controller.show(ceremony), true);
    h.elapsed(0);
    h.host.remove();
    h.windowEvent('resize');
    if (visibility) assert.deepEqual(h.sent, []);
    else expectAction(h, 'passkeySheetUnavailable');
    assert.equal(h.pendingTimers, 0);
    assert.equal(h.pendingFrames, 0);
  }
});

test('approval expires before the watchdog while cancellation stays available', () => {
  for (const [model, label, candidate] of [
    [ceremony, 'approve'],
    [{ ...ceremony, kind: 'create', matches: [] }, 'save'],
    [{ ...ceremony, kind: 'create', matches: [other] }, 'replace'],
    [{ ...ceremony, kind: 'create', matches: [preferred, other] }, other.title, true],
  ]) {
    const h = harness();
    assert.equal(h.controller.show(model), true);
    const action = h.button(label, candidate);
    h.elapsed(model.approvalCutoffMs);
    assert.equal(action.disabled, false);
    h.elapsed(1);
    assert.equal(action.disabled, true);
    assert.equal(h.shadow.querySelector('[role="status"]').textContent, t('passkeySheetApprovalExpired'));
    click(action);
    assert.deepEqual(h.sent, []);
    assert.equal(h.host.isConnected, true);
    click(h.button('cancel'));
    expectAction(h, 'passkeyCancelUI');
  }
});

test('a delayed cutoff timer cannot permit approval past the deadline', () => {
  const h = harness();
  assert.equal(h.controller.show(ceremony), true);
  h.elapsed(ceremony.approvalCutoffMs + 1, { runTimers: false });
  const approve = h.button('approve');
  click(approve);
  assert.equal(approve.disabled, true);
  assert.deepEqual(h.sent, []);
  assert.equal(h.host.isConnected, true);
});

test('a covered create picker row cannot select a replacement target', () => {
  const h = harness({ visibility: false });
  assert.equal(h.controller.show({ ...ceremony, kind: 'create', matches: [preferred, other] }), true);
  h.elapsed(600);
  click(h.button(other.title, true));
  assert.equal(h.shadow.querySelector('h2').textContent, t('chooseEntry'));
  assert.deepEqual(h.sent, []);
});
