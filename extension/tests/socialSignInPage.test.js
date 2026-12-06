// The page side of social sign-in (shared/social-sign-in.js startPage, wired by content.js): the
// ring for the method recorded on this exact host, trusted-click reporting, and the "Remember
// social sign-in" setting turned off and on while the page is loaded.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const social = require('../shared/social-sign-in.js');

function eventTarget() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn, options) { listeners.push({ type, fn, options }); },
    removeEventListener(type, fn) {
      const at = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (at !== -1) listeners.splice(at, 1);
    },
    dispatch(type, event) { listeners.filter((l) => l.type === type).forEach((l) => l.fn(event)); },
  };
}

// A page with one "Continue with GitHub" button on https://shop.example.
function world({ stored, host = 'shop.example', queueFrames = false } = {}) {
  const rendered = [];
  const frames = [];
  const retries = [];
  const actionReplies = [];
  const observers = [];
  const mutations = [];
  const intervals = new Map();
  const timeouts = new Map();
  let nextInterval = 0;
  let nextTimeout = 0;
  let elapsed = 0;
  const context = { alive: true };
  let rect = { left: 10, top: 20, width: 100, height: 40 };
  const button = {
    tagName: 'BUTTON', textContent: 'Continue with GitHub', isConnected: true, parentElement: null,
    getAttribute: () => null,
    closest: (selector) => (selector === 'form' ? null : button),
    contains: () => false,
    getBoundingClientRect: () => rect,
  };
  const buttons = [button];
  function element(tagName) {
    return Object.assign(eventTarget(), {
      tagName, children: [], attributes: {}, style: { cssText: '' }, textContent: '',
      setAttribute(name, value) { this.attributes[name] = value; },
      appendChild(child) { this.children.push(child); },
      getBoundingClientRect() { return { width: 140, height: 22 }; },
      attachShadow({ mode }) {
        this.shadowMode = mode;
        this.shadow = element('#shadow-root');
        return this.shadow;
      },
    });
  }
  const doc = Object.assign(eventTarget(), {
    querySelectorAll: () => buttons,
    body: { tagName: 'BODY' },
    documentElement: {
      clientWidth: 800, clientHeight: 600,
      appendChild(node) { rendered.push(node); node.remove = () => rendered.splice(rendered.indexOf(node), 1); },
    },
    createElement: element,
  });
  const win = Object.assign(eventTarget(), {
    scrollX: 0, scrollY: 0, navigator: {}, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    setInterval(fn) { intervals.set(++nextInterval, fn); return nextInterval; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, ms) { timeouts.set(++nextTimeout, { fn, due: elapsed + ms }); return nextTimeout; },
    clearTimeout(id) { timeouts.delete(id); },
  });
  const changed = { fns: [], addListener(fn) { this.fns.push(fn); }, removeListener(fn) { this.fns = this.fns.filter((f) => f !== fn); } };
  const sent = [];
  const replies = [];
  const env = {
    window: win,
    document: doc,
    location: { href: `https://${host}/login`, hostname: host },
    storage: { get: (keys, callback) => callback(stored === undefined ? {} : { [social.SETTING_KEY]: stored }) },
    storageChanged: changed,
    sendMessage(message, callback) {
      sent.push(message);
      const response = message.type === 'getSocialSignIn' ? replies.shift()
        : message.type === 'actOnSocialSignIn' ? actionReplies.shift() : { type: 'socialSignIn', enabled: true };
      if (typeof response === 'function') response(callback);
      else callback(response);
    },
    t: (key, [name] = []) => name ? `${key}:${name}` : key,
    now: () => 1_800_000_000_000,
    setTimeout: (fn, ms) => retries.push({ fn, ms }),
    requestAnimationFrame: (fn) => (queueFrames ? frames.push(fn) : fn()),
    cancelAnimationFrame(id) { if (id > 0) frames[id - 1] = () => {}; },
    contextAlive: () => context.alive,
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.observed = []; this.connected = true; observers.push(this); }
      observe(node) { this.observed.push(node); }
      disconnect() { this.connected = false; this.observed = []; }
      fire() { this.callback([]); }
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.connected = false; mutations.push(this); }
      observe(node, options) { this.connected = true; this.node = node; this.options = options; }
      disconnect() { this.connected = false; }
    },
  };
  return {
    env, button, buttons, rendered, sent, replies, actionReplies, frames, retries, observers, mutations, intervals,
    context, doc, win, changed, timeouts,
    mutate: (...records) => mutations.filter((observer) => observer.connected).forEach(({ callback }) => callback(records)),
    tickLayout: () => [...intervals.values()].forEach((fn) => fn()),
    advanceTimers(ms) {
      elapsed += ms;
      for (const [id, { fn, due }] of timeouts) {
        if (due > elapsed) continue;
        timeouts.delete(id);
        fn();
      }
    },
    moveTo: (next) => { rect = next; },
    flushFrames: () => frames.splice(0).forEach((fn) => fn()),
    click: () => doc.dispatch('click', { isTrusted: true, target: button }),
    setting: (newValue) => changed.fns.forEach((fn) => fn({ [social.SETTING_KEY]: { newValue } }, 'local')),
    types: () => sent.map((m) => m.type),
  };
}

const remembered = { type: 'socialSignIn', enabled: true, provider: 'github', host: 'shop.example' };

test('the remembered button is ringed and its clicks are reported', () => {
  const w = world({ stored: true });
  w.replies.push(remembered);
  const page = social.startPage(w.env);
  assert.equal(w.rendered.length, 1);
  assert.equal(page.snapshot().ringed, w.button);
  w.click();
  assert.deepEqual(w.sent.at(-1), { type: 'recordSocialSignIn', pageUrl: 'https://shop.example/login', provider: 'github', source: 'click' });
});

for (const [label, aria] of [
  ['Sign in with a PASSKEY', null],
  ['', 'Mit Passkey anmelden'],
  ['\u{423}\u{432}\u{456}\u{439}\u{442}\u{438} \u{437} \u{43a}\u{43b}\u{44e}\u{447}\u{435}\u{43c} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{443}', null],
  ['', '\u{412}\u{43e}\u{439}\u{442}\u{438} \u{441} \u{43a}\u{43b}\u{44e}\u{447}\u{43e}\u{43c} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{430}'],
]) {
  test(`a recorded passkey rings a button labeled ${label || aria} without reporting a social click`, () => {
    const w = world({ stored: true });
    const passkey = {
      ...w.button, textContent: label, innerText: label,
      getAttribute: (name) => name === 'aria-label' ? aria : null,
    };
    w.buttons.push(passkey);
    w.replies.push({ ...remembered, provider: 'passkey' });
    const page = social.startPage(w.env);
    assert.equal(page.snapshot().ringed, passkey);
    const [ring, badge] = w.rendered[0].shadow.children;
    assert.match(ring.style.cssText, /border:2px solid/);
    assert.equal(badge.textContent, 'socialSignInLastTimePasskey');
    assert.equal(badge.children.length, 0);
    passkey.closest = () => passkey;
    w.doc.dispatch('click', { isTrusted: true, target: passkey });
    assert.deepEqual(w.types(), ['getSocialSignIn']);
  });
}

for (const [tagName, attributes] of [
  ['BUTTON', {}],
  ['DIV', { role: 'button' }],
  ['INPUT', { type: 'submit' }],
  ['INPUT', { type: 'button' }],
]) {
  test(`a passkey ${[tagName, ...Object.values(attributes)].join(' ')} takes priority over an earlier link`, () => {
    const w = world();
    const label = 'Sign in with a passkey';
    const link = { ...w.button, tagName: 'A', textContent: label, getAttribute: (name) => name === 'href' ? '/passkey' : null };
    const control = {
      ...w.button, tagName, textContent: tagName === 'INPUT' ? '' : label, value: label,
      getAttribute: (name) => attributes[name] ?? null,
    };
    w.buttons.push(link, control);
    w.replies.push({ ...remembered, provider: 'passkey' });
    assert.equal(social.startPage(w.env).snapshot().ringed, control);
  });
}

test('a sign-in link may be ringed when it is the only passkey sign-in control', () => {
  const w = world();
  const link = { ...w.button, tagName: 'A', textContent: 'Sign in with a passkey', getAttribute: (name) => name === 'href' ? '/passkey' : null };
  w.buttons.push(link);
  w.replies.push({ ...remembered, provider: 'passkey' });
  assert.equal(social.startPage(w.env).snapshot().ringed, link);
});

test('passkey learning and account-management controls are skipped in all supported languages', () => {
  for (const label of [
    'Learn about passkeys', 'Create a passkey', 'Add a passkey', 'Register a passkey',
    'Set up a passkey', 'Manage passkeys',
    '\u{414}\u{456}\u{437}\u{43d}\u{430}\u{442}\u{438}\u{441}\u{44f} \u{43f}\u{440}\u{43e} \u{43a}\u{43b}\u{44e}\u{447}\u{456} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{443}',
    '\u{421}\u{442}\u{432}\u{43e}\u{440}\u{438}\u{442}\u{438} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{443}',
    '\u{414}\u{43e}\u{434}\u{430}\u{442}\u{438} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{443}',
    '\u{417}\u{430}\u{440}\u{435}\u{454}\u{441}\u{442}\u{440}\u{443}\u{432}\u{430}\u{442}\u{438} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{443}',
    '\u{41d}\u{430}\u{43b}\u{430}\u{448}\u{442}\u{443}\u{432}\u{430}\u{442}\u{438} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{443}',
    '\u{41a}\u{435}\u{440}\u{443}\u{432}\u{430}\u{442}\u{438} \u{43a}\u{43b}\u{44e}\u{447}\u{430}\u{43c}\u{438} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{443}',
    '\u{423}\u{437}\u{43d}\u{430}\u{442}\u{44c} \u{43e} \u{43a}\u{43b}\u{44e}\u{447}\u{430}\u{445} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{430}',
    '\u{421}\u{43e}\u{437}\u{434}\u{430}\u{442}\u{44c} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{430}',
    '\u{414}\u{43e}\u{431}\u{430}\u{432}\u{438}\u{442}\u{44c} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{430}',
    '\u{417}\u{430}\u{440}\u{435}\u{433}\u{438}\u{441}\u{442}\u{440}\u{438}\u{440}\u{43e}\u{432}\u{430}\u{442}\u{44c} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{430}',
    '\u{41d}\u{430}\u{441}\u{442}\u{440}\u{43e}\u{438}\u{442}\u{44c} \u{43a}\u{43b}\u{44e}\u{447} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{430}',
    '\u{423}\u{43f}\u{440}\u{430}\u{432}\u{43b}\u{44f}\u{442}\u{44c} \u{43a}\u{43b}\u{44e}\u{447}\u{430}\u{43c}\u{438} \u{434}\u{43e}\u{441}\u{442}\u{443}\u{43f}\u{430}',
    'Mehr über Passkeys erfahren', 'Passkey erstellen', 'Passkey hinzufügen',
    'Passkey registrieren', 'Passkey einrichten', 'Passkeys verwalten',
  ]) {
    const w = world();
    w.buttons.push({
      ...w.button, textContent: label,
      getAttribute: (name) => name === 'aria-label' ? 'Continue with a passkey' : null,
    });
    w.replies.push({ ...remembered, provider: 'passkey' });
    assert.equal(social.startPage(w.env).snapshot().ringed, null, label);
  }
});

for (const provider of ['passkey', 'password']) {
  test(`a ${provider} record does not ring the social button`, () => {
    const w = world({ stored: true });
    w.replies.push({ ...remembered, provider });
    const page = social.startPage(w.env);
    assert.equal(page.snapshot().remembered, provider);
    assert.equal(w.rendered.length, 0);
  });
}

test('a method recorded on another host is never ringed', () => {
  const w = world({ stored: true });
  w.replies.push({ ...remembered, host: 'accounts.shop.example' });
  social.startPage(w.env);
  assert.equal(w.rendered.length, 0);
});

test('turned off while the page is open: the ring goes and clicks are no longer reported', () => {
  const w = world({ stored: true });
  w.replies.push(remembered);
  const page = social.startPage(w.env);
  assert.equal(w.rendered.length, 1);
  w.setting(false);
  assert.equal(w.rendered.length, 0);
  assert.equal(page.snapshot().enabled, false);
  const before = w.sent.length;
  w.click();
  w.env.window.dispatch('blur', { isTrusted: true });
  assert.equal(w.sent.length, before, 'nothing is reported while off');
});

test('turned back on while the page is open: the lookup resumes and the ring returns', () => {
  const w = world({ stored: true });
  w.replies.push(remembered);
  social.startPage(w.env);
  w.setting(false);
  w.replies.push(remembered);
  w.setting(true);
  assert.deepEqual(w.types(), ['getSocialSignIn', 'getSocialSignIn']);
  assert.equal(w.rendered.length, 1);
  w.click();
  assert.equal(w.types().at(-1), 'recordSocialSignIn');
  // The same value again is not a transition: no extra lookup.
  w.setting(true);
  assert.equal(w.types().filter((t) => t === 'getSocialSignIn').length, 2);
});

test('a cached "off" still asks on page load, and an "on" answer turns the page on', () => {
  const w = world({ stored: false });
  w.replies.push(remembered);
  const page = social.startPage(w.env);
  assert.deepEqual(w.types(), ['getSocialSignIn'], 'the cached value never skips the lookup');
  assert.equal(page.snapshot().enabled, true);
  assert.equal(w.rendered.length, 1);
});

test('an "off" answer on page load keeps the page quiet', () => {
  const w = world({ stored: true });
  w.replies.push({ type: 'socialSignIn', enabled: false });
  social.startPage(w.env);
  w.click();
  assert.deepEqual(w.types(), ['getSocialSignIn']);
  assert.equal(w.rendered.length, 0);
});

test('the ring follows the button when its layout changes, at most once per frame', () => {
  const w = world({ stored: true, queueFrames: true });
  w.replies.push(remembered);
  social.startPage(w.env);
  const ring = w.rendered[0];
  assert.equal(ring.style.left, '6px');
  assert.equal(w.observers.length, 1);
  const observer = w.observers[0];
  assert.deepEqual(observer.observed, [w.button, w.doc.body]);
  w.moveTo({ left: 50, top: 120, width: 100, height: 40 });
  observer.fire();
  observer.fire();
  observer.fire();
  assert.equal(w.frames.length, 1, 'three resizes in one frame schedule one placement');
  assert.equal(ring.style.left, '6px', 'nothing moves before the frame');
  w.flushFrames();
  assert.equal(ring.style.left, '46px');
  assert.equal(ring.style.top, '116px');
  // Turning the setting off disconnects the observer along with the ring.
  w.setting(false);
  assert.equal(observer.connected, false);
});

test('a lost extension context removes the ring and every listener at the next event', () => {
  const w = world({ stored: true });
  w.replies.push(remembered);
  const page = social.startPage(w.env);
  assert.equal(w.rendered.length, 1);
  assert.ok(w.doc.listeners.length > 0 && w.win.listeners.length > 0);
  w.context.alive = false;
  const before = w.sent.length;
  w.click();
  assert.equal(w.sent.length, before, 'nothing is sent from a dead context');
  assert.equal(w.rendered.length, 0);
  assert.equal(w.observers[0].connected, false);
  assert.equal(w.doc.listeners.length, 0);
  assert.equal(w.win.listeners.length, 0);
  assert.equal(w.changed.fns.length, 0);
  assert.equal(page.snapshot().stopped, true);
});

test('a lost context noticed by a resize or a setting change also tears down', () => {
  for (const trigger of ['resize', 'setting']) {
    const w = world({ stored: true });
    w.replies.push(remembered);
    social.startPage(w.env);
    w.context.alive = false;
    if (trigger === 'resize') w.observers[0].fire();
    else w.setting(true);
    assert.equal(w.rendered.length, 0, trigger);
    assert.equal(w.doc.listeners.length, 0, trigger);
  }
});

test('a send that throws (context invalidated mid-call) stops the page instead of throwing', () => {
  const w = world({ stored: true });
  w.replies.push(remembered);
  const page = social.startPage(w.env);
  w.env.sendMessage = () => { throw new Error('Extension context invalidated.'); };
  assert.doesNotThrow(() => w.click());
  assert.equal(page.snapshot().stopped, true);
  assert.equal(w.rendered.length, 0);
});

test('stop is idempotent and leaves nothing behind', () => {
  const w = world({ stored: true });
  w.replies.push(remembered);
  const page = social.startPage(w.env);
  page.stop();
  page.stop();
  assert.equal(w.rendered.length, 0);
  assert.equal(w.doc.listeners.length + w.win.listeners.length + w.changed.fns.length, 0);
});

const google = { ...remembered, provider: 'google' };
const observedX = { host: 'shop.example', provider: 'x', firstSeen: 1000, lastSeen: 2000 };
const xMethod = { ...remembered, provider: 'x' };

function worldWithSocialButtons() {
  const w = world({ stored: true });
  const googleButton = { ...w.button, textContent: 'Continue with Google' };
  const xButton = {
    ...w.button, textContent: 'Continue with X',
    getBoundingClientRect: () => ({ left: 70, top: 140, width: 180, height: 44 }),
  };
  w.buttons.push(googleButton, xButton);
  return { ...w, googleButton, xButton };
}

function ringParts(w) {
  assert.equal(w.rendered.length, 1);
  const host = w.rendered[0];
  assert.equal(host.shadowMode, 'closed');
  const [ring, badge] = host.shadow.children;
  return { host, ring, badge, controls: badge.children.filter((child) => child.tagName === 'button') };
}

function activate(control, isTrusted = true) {
  let stopped = false;
  control.dispatch('click', { isTrusted, stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, true, 'activation is stopped at the control');
}

for (const reply of [xMethod, { type: 'queued' }]) {
  test(`trusted Remember changes the dashed X ring to solid after ${reply.type}`, () => {
    const w = worldWithSocialButtons();
    w.replies.push({ ...google, unconfirmed: observedX });
    const page = social.startPage(w.env);
    const { host, ring, badge, controls } = ringParts(w);
    assert.equal(page.snapshot().ringed, w.xButton);
    assert.match(ring.style.cssText, /border:2px dashed /);
    assert.match(host.style.cssText, /pointer-events:none/);
    assert.doesNotMatch(ring.style.cssText + badge.style.cssText, /pointer-events:auto/);
    assert.match(badge.textContent, /socialSignInRememberQuestion:X/);
    assert.deepEqual(controls.map((button) => button.textContent), ['✓', '✗']);
    assert.deepEqual(controls.map((button) => button.attributes['aria-label']),
      ['socialSignInRemember', 'socialSignInDismiss']);
    for (const control of controls) assert.match(control.style.cssText, /pointer-events:auto/);

    activate(controls[0], false);
    activate(controls[1], false);
    assert.deepEqual(w.types(), ['getSocialSignIn']);
    let respond;
    w.actionReplies.push((callback) => { respond = callback; });
    activate(controls[0]);
    assert.deepEqual(w.sent.at(-1), {
      type: 'actOnSocialSignIn', action: 'confirm', pageUrl: w.env.location.href, observation: observedX,
    });
    assert.match(ringParts(w).ring.style.cssText, /border:2px dashed /);
    respond(reply);
    assert.equal(page.snapshot().ringed, w.xButton);
    assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);
    assert.equal(ringParts(w).controls.length, 0);
  });
}

for (const [description, reply] of [
  ['a success for a different provider', google],
]) {
  test(`trusted Remember can be retried after ${description}`, () => {
    const w = worldWithSocialButtons();
    w.replies.push({ ...google, unconfirmed: observedX });
    w.actionReplies.push(reply, xMethod);
    const page = social.startPage(w.env);
    const request = {
      type: 'actOnSocialSignIn', action: 'confirm', pageUrl: w.env.location.href, observation: observedX,
    };

    activate(ringParts(w).controls[0]);
    assert.deepEqual(w.sent.slice(1), [request]);
    const { ring, controls } = ringParts(w);
    assert.equal(page.snapshot().ringed, w.xButton);
    assert.match(ring.style.cssText, /border:2px dashed /);
    assert.deepEqual(controls.map((button) => button.textContent), ['✓', '✗']);

    activate(controls[0]);
    assert.deepEqual(w.sent.slice(1), [request, request]);
    assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);
  });
}

test('Dismiss restores the confirmed method or removes the only ring', () => {
  for (const confirmed of [google, { type: 'socialSignIn', enabled: true }]) {
    const w = worldWithSocialButtons();
    w.replies.push({ ...confirmed, unconfirmed: observedX });
    w.actionReplies.push(confirmed);
    const page = social.startPage(w.env);
    activate(ringParts(w).controls[1]);
    assert.deepEqual(w.sent.at(-1), {
      type: 'actOnSocialSignIn', action: 'dismiss', pageUrl: w.env.location.href, observation: observedX,
    });
    if (confirmed.provider) {
      assert.equal(page.snapshot().ringed, w.googleButton);
      assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);
    } else {
      assert.equal(w.rendered.length, 0);
    }
  }
});

test('locked lookups draw nothing and a missing X target waits for a retry', () => {
  const locked = worldWithSocialButtons();
  locked.replies.push({ type: 'locked' });
  social.startPage(locked.env);
  assert.equal(locked.rendered.length, 0);

  const w = worldWithSocialButtons();
  w.buttons.pop();
  w.replies.push({ ...google, unconfirmed: observedX });
  const page = social.startPage(w.env);
  assert.equal(w.rendered.length, 0, 'Google does not take the place of the missing X button');
  const retry = w.retries.shift();
  assert.equal(retry.ms, 1000);
  w.buttons.push(w.xButton);
  retry.fn();
  assert.equal(page.snapshot().ringed, w.xButton);
  assert.equal(ringParts(w).host.style.left, '66px');
});

test('disabling fences delayed action, lookup and retry callbacks', () => {
  const w = worldWithSocialButtons();
  w.replies.push({ ...google, unconfirmed: observedX });
  social.startPage(w.env);
  let respond;
  w.actionReplies.push((callback) => { respond = callback; });
  const [remember] = ringParts(w).controls;
  activate(remember);
  w.setting(false);
  respond(xMethod);
  activate(remember);
  assert.equal(w.rendered.length, 0);
  assert.deepEqual(w.types(), ['getSocialSignIn', 'actOnSocialSignIn']);

  let finishLookup;
  w.replies.push((callback) => { finishLookup = callback; });
  w.setting(true);
  w.setting(false);
  finishLookup({ ...google, unconfirmed: observedX });
  assert.equal(w.rendered.length, 0);

  w.buttons.pop();
  w.replies.push({ ...google, unconfirmed: observedX });
  w.setting(true);
  const retry = w.retries.shift();
  assert.ok(retry);
  w.setting(false);
  w.buttons.push(w.xButton);
  retry.fn();
  assert.equal(w.rendered.length, 0);
});

test('Dismiss restores the last confirmed ring when the app becomes unavailable', () => {
  for (const reply of [
    { type: 'locked' },
    { type: 'pairingRequired' },
    { type: 'error', code: 'connection_unavailable', message: 'connection_unavailable' },
  ]) {
    const w = worldWithSocialButtons();
    w.replies.push({ ...google, unconfirmed: observedX });
    w.actionReplies.push(reply);
    const page = social.startPage(w.env);
    activate(ringParts(w).controls[1]);
    assert.equal(page.snapshot().ringed, w.googleButton);
    assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);
  }
});

for (const [description, reply] of [
  ['an invalid_request error', { type: 'error', message: 'invalid_request' }],
  ['an empty reply', undefined],
]) {
  for (const action of [0, 1]) {
    test(`${action ? 'Dismiss' : 'Remember'} after ${description} stops offering the stale observation`, () => {
      const w = worldWithSocialButtons();
      w.replies.push({ ...google, unconfirmed: observedX });
      w.actionReplies.push(reply);
      w.replies.push(google);
      const page = social.startPage(w.env);
      activate(ringParts(w).controls[action]);
      assert.deepEqual(w.types(), ['getSocialSignIn', 'actOnSocialSignIn', 'getSocialSignIn'], 'a fresh view is requested');
      assert.equal(page.snapshot().ringed, w.googleButton);
      assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);
      assert.equal(ringParts(w).controls.length, 0);
    });
  }
}

for (const [description, reply] of [
  ['an invalid_request error', { type: 'error', message: 'invalid_request' }],
  ['an empty reply', undefined],
]) {
  for (const [outcome, recovery, expected] of [
    ['an empty recovery keeps searching for the late confirmed button', undefined, 'googleButton'],
    ['a usable recovery replaces the confirmed search', remembered, 'button'],
  ]) {
    test(`after ${description}, ${outcome}`, () => {
      const w = world({ stored: true });
      const googleButton = { ...w.button, textContent: 'Continue with Google' };
      const xButton = {
        ...w.button, textContent: 'Continue with X',
        getBoundingClientRect: () => ({ left: 70, top: 140, width: 180, height: 44 }),
      };
      w.buttons.push(xButton);
      let respondAction;
      let respondLookup;
      w.replies.push({ ...google, unconfirmed: observedX }, (callback) => { respondLookup = callback; });
      w.actionReplies.push((callback) => { respondAction = callback; });
      const page = social.startPage(w.env);
      assert.equal(page.snapshot().ringed, xButton);
      activate(ringParts(w).controls[0]);
      respondAction(reply);
      assert.deepEqual(w.types(), ['getSocialSignIn', 'actOnSocialSignIn', 'getSocialSignIn']);
      assert.equal(w.rendered.length, 0, 'the confirmed Google button is not mounted yet');
      respondLookup(recovery);
      w.buttons.push(googleButton);
      w.retries.splice(0).forEach(({ fn }) => fn());
      const target = expected === 'googleButton' ? googleButton : w.button;
      assert.equal(page.snapshot().ringed, target);
      assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);
      assert.equal(ringParts(w).controls.length, 0);
    });
  }
}

test('a refused Remember is offered again when the fresh view still has the observation', () => {
  const w = worldWithSocialButtons();
  w.replies.push({ ...google, unconfirmed: observedX }, { ...google, unconfirmed: observedX });
  w.actionReplies.push({ type: 'error', message: 'invalid_request' }, xMethod);
  const page = social.startPage(w.env);
  activate(ringParts(w).controls[0]);
  assert.equal(page.snapshot().ringed, w.xButton);
  assert.match(ringParts(w).ring.style.cssText, /border:2px dashed /);
  activate(ringParts(w).controls[0]);
  assert.deepEqual(w.types(), ['getSocialSignIn', 'actOnSocialSignIn', 'getSocialSignIn', 'actOnSocialSignIn']);
  assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);
});

test('a replaced button is found again and an in-flight action still lands', () => {
  const w = worldWithSocialButtons();
  w.replies.push({ ...google, unconfirmed: observedX });
  const page = social.startPage(w.env);
  let respond;
  w.actionReplies.push((callback) => { respond = callback; });
  activate(ringParts(w).controls[0]);

  // The page swaps the X button for a new node: nothing to ring until the search finds it.
  const replacement = { ...w.xButton, isConnected: true };
  w.xButton.isConnected = false;
  w.buttons.splice(w.buttons.indexOf(w.xButton), 1);
  w.observers.at(-1).fire();
  assert.equal(w.rendered.length, 0);
  const retry = w.retries.shift();
  assert.equal(retry.ms, 1000);
  w.buttons.push(replacement);
  retry.fn();
  assert.equal(page.snapshot().ringed, replacement);
  assert.match(ringParts(w).ring.style.cssText, /border:2px dashed /);

  respond(xMethod);
  assert.equal(page.snapshot().ringed, replacement);
  assert.match(ringParts(w).ring.style.cssText, /border:2px solid /);

  // A replacement already in place is ringed in the same placement.
  const again = { ...replacement };
  replacement.isConnected = false;
  w.buttons.splice(w.buttons.indexOf(replacement), 1, again);
  w.observers.at(-1).fire();
  assert.equal(page.snapshot().ringed, again);
});

test('the badge goes below the ring when there is no room above it', () => {
  const w = world({ stored: true, queueFrames: true });
  w.replies.push(remembered);
  social.startPage(w.env);
  const badge = w.rendered[0].shadow.children[1];
  assert.equal(badge.style.top, '100%', 'a button near the top of the viewport');
  assert.equal(badge.style.bottom, 'auto');
  w.moveTo({ left: 10, top: 200, width: 100, height: 40 });
  w.observers[0].fire();
  w.flushFrames();
  assert.equal(badge.style.bottom, '100%');
  assert.equal(badge.style.top, 'auto');
});

function layoutWorld() {
  const w = world({ stored: true, queueFrames: true, host: 'github.com' });
  w.button.textContent = 'Continue with Google';
  w.replies.push({ ...google, host: 'github.com' });
  w.moveTo({ left: 100, top: 200, width: 260, height: 40 });
  return w;
}

function addNearbyControl(w, textContent, left, top, width, height) {
  const control = {
    ...w.button, textContent,
    getBoundingClientRect: () => ({ left, top, width, height }),
  };
  w.buttons.push(control);
  return control;
}

test('the badge moves below the Google button to clear the passkey button above', () => {
  const w = layoutWorld();
  addNearbyControl(w, 'Continue with passkey', 100, 154, 260, 38);
  social.startPage(w.env);
  assert.equal(ringParts(w).badge.style.top, '100%');
});

test('adding and removing an absolute control repositions the badge without a resize', () => {
  const w = layoutWorld();
  social.startPage(w.env);
  const { host, badge } = ringParts(w);
  assert.equal(badge.style.bottom, '100%');
  const blocker = addNearbyControl(w, 'Continue with passkey', 100, 154, 260, 38);
  blocker.nodeType = 1;
  blocker.style = { position: 'absolute' };
  blocker.matches = (selector) => selector.includes('button');
  w.mutate({ type: 'childList', target: w.doc.body, addedNodes: [blocker], removedNodes: [] });
  w.advanceTimers(100);
  w.flushFrames();
  assert.equal(host.style.top, '196px');
  assert.equal(badge.style.top, '100%');

  w.buttons.pop();
  w.mutate({ type: 'childList', target: w.doc.body, addedNodes: [], removedNodes: [blocker] });
  w.advanceTimers(100);
  w.flushFrames();
  assert.equal(host.style.top, '196px');
  assert.equal(badge.style.bottom, '100%');
});

test('a spacer moves an existing control into the badge without moving the target', () => {
  const w = layoutWorld();
  const blocker = addNearbyControl(w, 'Continue with passkey', 100, 110, 260, 38);
  social.startPage(w.env);
  const { host, badge } = ringParts(w);
  assert.equal(badge.style.bottom, '100%');

  const spacer = w.doc.createElement('div');
  blocker.getBoundingClientRect = () => ({ left: 100, top: 154, width: 260, height: 38 });
  w.mutate({ type: 'childList', target: w.doc.body, addedNodes: [spacer], removedNodes: [] });
  w.advanceTimers(100);
  w.flushFrames();
  assert.equal(host.style.top, '196px');
  assert.equal(badge.style.top, '100%');
});

for (const blockInside of [false, true]) {
  test(`a badge blocked above and below ${blockInside ? 'leaves only the ring' : 'sits on the top-right border'}`, () => {
    const w = layoutWorld();
    addNearbyControl(w, 'Continue with passkey', 100, 154, 260, 30);
    addNearbyControl(w, 'Sign up', 100, 250, 260, 25);
    if (blockInside) addNearbyControl(w, 'Help', 300, 190, 60, 16);
    social.startPage(w.env);
    const { host, badge } = ringParts(w);
    assert.equal(host.style.top, '196px');
    if (blockInside) {
      assert.equal(badge.style.display, 'none');
    } else {
      assert.notEqual(badge.style.display, 'none');
      assert.equal(badge.style.right, '4px');
      assert.equal(badge.style.top, '-11px');
    }
  });
}

test('body mutations coalesce and move the ring without a resize', () => {
  const w = layoutWorld();
  social.startPage(w.env);
  const { host } = ringParts(w);
  w.moveTo({ left: 100, top: 225, width: 260, height: 40 });
  w.mutate({ type: 'attributes', attributeName: 'title' });
  assert.equal(w.frames.length, 0);
  w.mutate({ type: 'attributes', attributeName: 'aria-busy' });
  w.mutate({ type: 'childList' });
  assert.equal(w.frames.length, 1);
  assert.equal(host.style.top, '196px');
  w.flushFrames();
  assert.equal(host.style.top, '221px');
});

test('brief layout checks catch position-only shifts after mount and after a later mutation', () => {
  const w = layoutWorld();
  social.startPage(w.env);
  const { host } = ringParts(w);
  w.moveTo({ left: 100, top: 225, width: 260, height: 40 });
  w.tickLayout();
  w.flushFrames();
  assert.equal(host.style.top, '221px');
  for (let i = 0; i < 30; i += 1) w.tickLayout();
  assert.equal(w.intervals.size, 0, 'a stable page stops polling');

  w.mutate({ type: 'attributes', attributeName: 'class' });
  w.flushFrames();
  w.moveTo({ left: 120, top: 255, width: 260, height: 40 });
  w.tickLayout();
  w.flushFrames();
  assert.equal(host.style.left, '116px');
  assert.equal(host.style.top, '251px');
});

test('steady style mutations cap collision scans, keep a trailing recheck and let the layout poll stop', () => {
  const w = layoutWorld();
  const unrelated = addNearbyControl(w, 'Help', 500, 300, 75, 38);
  social.startPage(w.env);
  let collisionScans = 0;
  w.doc.querySelectorAll = () => {
    collisionScans += 1;
    return w.buttons;
  };
  for (let i = 0; i < 50; i += 1) {
    w.mutate({ type: 'attributes', attributeName: 'style', target: unrelated });
    w.advanceTimers(16);
    w.flushFrames();
    w.tickLayout();
  }
  assert.ok(collisionScans <= 8, `scanned ${collisionScans} times in 800 ms`);
  assert.equal(w.intervals.size, 0);

  unrelated.getBoundingClientRect = () => ({ left: 100, top: 154, width: 260, height: 38 });
  w.mutate({ type: 'attributes', attributeName: 'style', target: unrelated });
  w.flushFrames();
  assert.equal(ringParts(w).badge.style.bottom, '100%');
  w.advanceTimers(100);
  w.flushFrames();
  assert.equal(ringParts(w).badge.style.top, '100%');
});

test('a queued mutation must not swallow a resize of another control in the same frame', () => {
  const w = layoutWorld();
  social.startPage(w.env);
  let collisionScans = 0;
  w.doc.querySelectorAll = () => {
    collisionScans += 1;
    return w.buttons;
  };
  addNearbyControl(w, 'Continue with passkey', 100, 154, 260, 38);
  w.mutate({ type: 'childList' });
  w.observers[0].fire();
  w.flushFrames();
  w.advanceTimers(100);
  w.flushFrames();
  assert.equal(collisionScans, 1);
  assert.equal(ringParts(w).badge.style.top, '100%');
});

test('body mutations reattach the ring and release observation when no replacement remains', () => {
  const w = layoutWorld();
  const page = social.startPage(w.env);
  const replacement = addNearbyControl(w, 'Continue with Google', 120, 250, 280, 50);
  w.buttons.shift();
  w.button.isConnected = false;
  w.mutate({ type: 'childList' });
  w.flushFrames();
  assert.equal(page.snapshot().ringed, replacement);
  assert.equal(ringParts(w).host.style.top, '246px');
  assert.equal(ringParts(w).host.style.height, '58px');
  assert.equal(w.observers[0].connected, false);

  replacement.isConnected = false;
  w.buttons.pop();
  w.mutate({ type: 'childList' });
  w.flushFrames();
  assert.equal(w.rendered.length, 0);
  assert.ok(w.observers.every(({ connected }) => !connected));
  assert.ok(w.mutations.length > 0 && w.mutations.every(({ connected }) => !connected));
  assert.equal(w.intervals.size, 0);
});

test('disabling the overlay disconnects its body observer and stops layout checks', () => {
  const w = layoutWorld();
  social.startPage(w.env);
  const observer = w.mutations.find(({ node }) => node === w.doc.body);
  assert.equal(observer?.options.subtree, true);
  assert.equal(observer.options.childList, true);
  assert.equal(observer.options.attributes, true);
  assert.equal(w.intervals.size, 1);
  w.mutate({ type: 'childList' });
  assert.equal(w.timeouts.size, 1);
  w.setting(false);
  w.flushFrames();
  assert.equal(w.rendered.length, 0);
  assert.equal(w.timeouts.size, 0);
  assert.equal(observer.connected, false);
  assert.equal(w.observers[0].connected, false);
  assert.equal(w.intervals.size, 0);
});

const { createSocialSaveCardPage } = require('../content.js');
const createSocialSaveSheet = (env) => require('../shared/social-save-sheet.js').createController(env);
const { harness: sheetHarness, click: clickSheet, event: sheetEvent } = require('./pageSheetHarness.js');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const worker = { id: 'mypass', url: 'chrome-extension://mypass/background-loader.js' };
const pageUrl = 'https://shop.example/login';
const origin = 'https://shop.example';
const clickMessage = { type: 'recordSocialSignIn', pageUrl, provider: 'github', source: 'click' };
const landingObservation = { provider: 'github', firstSeen: 4999, lastSeen: 4999 };
const show = {
  type: 'socialSaveCardShow', cardId: 'one', pageUrl, origin,
  host: 'shop.example', provider: 'github', deadlineMs: 66_000, observation: landingObservation
};
const popupClickId = 'c01fd104-7835-4db4-bf63-2fb04f232fa5';
const popupObservation = { provider: 'github', firstSeen: 6000, lastSeen: 6000, clickId: popupClickId };
const request = { type: 'socialSaveCardRequest', trigger: { navigationStart: 5000 }, observation: landingObservation };
const popupRequest = {
  type: 'socialSaveCardRequest', trigger: { provider: 'github', clickId: popupClickId, clickedAt: 6000 },
  observation: popupObservation
};
const unavailable = { type: 'socialSaveCardUnavailable' };
const equalTimeObservation = { ...landingObservation, clickId: '708b0a97-588e-4eec-a6c5-67fbc5238a9b' };
const replacedObservation = { ...equalTimeObservation, clickId: '5f236aae-5121-484c-8eec-a7023cfeed6c' };

function saveCardPage({
  hidden = false, observation = landingObservation, read = async (sample) => sample,
  send = () => Promise.resolve(unavailable)
} = {}) {
  const w = world();
  const requests = [];
  const shown = [];
  const dismissed = [];
  let higher = false;
  let clock = 6000;
  let disposals = 0;
  w.win.performance = { timeOrigin: 5000 };
  w.doc.hidden = hidden;
  Object.assign(w.env.location, { protocol: 'https:', origin });
  const coordinator = createSocialSaveCardPage({
    window: w.win, document: w.doc, location: w.env.location, now: () => clock,
    workerId: worker.id, workerUrl: worker.url, higherPriorityOpen: () => higher,
    readObservation: (host) => read(host === 'shop.example' ? observation : undefined),
    send(msg) { requests.push(msg); return send(msg); },
    sheet: {
      show(model) { shown.push(model); return true; },
      dismiss(model) { dismissed.push(model); },
      dispose() { disposals++; }
    }
  });
  const activate = (type, isTrusted = true) => w.win.dispatch(type, { isTrusted });
  const hide = (value, isTrusted = true) => {
    w.doc.hidden = value;
    w.doc.dispatch('visibilitychange', { isTrusted });
  };
  return {
    ...w, coordinator, requests, shown, dismissed, activate, hide,
    setObservation: (value) => { observation = value; },
    notifyStorageChange: () => coordinator.noteObservationChanged('shop.example'),
    clickProvider: () => coordinator.noteProviderClick({ ...clickMessage, clickId: popupClickId }, clock),
    advance: (ms) => { clock += ms; },
    setHigher: () => { higher = true; },
    disposals: () => disposals
  };
}

const settle = () => new Promise(setImmediate);

test('OAuth return rejects older observations while its click is still being written', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await settle();
  w.clickProvider();
  w.activate('blur');
  w.activate('focus');
  for (const [provider, clickId] of [['google', popupClickId], ['github', equalTimeObservation.clickId]]) {
    const observation = { provider, firstSeen: 6000, lastSeen: 6000, clickId };
    w.setObservation(observation);
    w.notifyStorageChange();
    deliverSaveCardRetry(w, popupObservation);
    await settle();
    assert.deepEqual(w.requests, [request]);
    assert.equal(w.coordinator.handleMessage({ ...show, provider, observation }, worker), undefined);
  }
  w.setObservation(popupObservation);
  w.notifyStorageChange();
  await Promise.resolve();
  assert.deepEqual(w.requests, [request, popupRequest]);
  assert.equal(w.coordinator.handleMessage({ ...show, observation: popupObservation }, worker)?.type, 'socialSaveCardMounted');
});

test('a landing retry only mounts the observation sampled for its request', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await settle();
  const observation = { provider: 'github', firstSeen: 4997, lastSeen: 4997 };
  w.setObservation(observation);
  deliverSaveCardRetry(w);
  await Promise.resolve();
  const replacement = { ...observation, lastSeen: 4999 };
  assert.equal(w.coordinator.handleMessage({ ...show, observation: replacement }, worker), undefined);
  assert.equal(w.coordinator.handleMessage({ ...show, observation }, worker)?.type, 'socialSaveCardMounted');
});

test('a late retry for a different click at the same time cannot replace the live landing observation', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await settle();
  w.hide(true);
  w.setObservation(equalTimeObservation);
  w.notifyStorageChange();
  deliverSaveCardRetry(w, replacedObservation);
  assert.deepEqual(w.requests, [request]);
  w.hide(false);
  await Promise.resolve();
  assert.deepEqual(w.requests, [request, { ...request, observation: equalTimeObservation }]);
  assert.equal(w.coordinator.handleMessage({ ...show, observation: equalTimeObservation }, worker)?.type,
    'socialSaveCardMounted');
});

function deliverSaveCardRetry(w, observation) {
  w.coordinator.handleMessage({
    type: 'socialSaveCardRetry', pageUrl, origin, ...(observation && { observation })
  }, worker);
}

test('a current worker retry survives an older retry queued during its in-flight request', async () => {
  let finishCurrent;
  let hold = false;
  const w = saveCardPage({ send: () => {
    if (hold && !finishCurrent) return new Promise((resolve) => { finishCurrent = resolve; });
    return Promise.resolve(unavailable);
  } });
  w.coordinator.start();
  await settle();
  hold = true;
  w.notifyStorageChange();
  await Promise.resolve();
  w.hide(true);
  deliverSaveCardRetry(w, { ...landingObservation, lastSeen: 4997, firstSeen: 4997 });
  finishCurrent({ type: 'socialSaveCardWaiting' });
  await settle();
  deliverSaveCardRetry(w);
  assert.deepEqual(w.requests, [request, request]);
  w.hide(false);
  await Promise.resolve();
  assert.deepEqual(w.requests, [request, request, request]);
  assert.deepEqual(w.coordinator.handleMessage(show, worker), { type: 'socialSaveCardMounted', cardId: 'one' });
});

function permutations(events) {
  if (!events.length) return [[]];
  return events.flatMap((event) => permutations(events.filter((other) => other !== event))
    .map((rest) => [event, ...rest]));
}

for (const [scenario, current, stale, secondRetry] of [
  ['different timestamps', landingObservation, { provider: 'google', firstSeen: 4997, lastSeen: 4997 }],
  ['equal timestamps and an obsolete retry', equalTimeObservation, replacedObservation,
    { provider: 'apple', firstSeen: 4997, lastSeen: 4997 }],
]) {
  test(`every arrival order requests the live social observation (${scenario})`, async (t) => {
    const events = {
      'first worker retry': (w) => deliverSaveCardRetry(w, stale),
      'second worker retry': (w) => deliverSaveCardRetry(w, secondRetry),
      'storage notice': (w) => {
        w.setObservation({ provider: 'apple', firstSeen: 4998, lastSeen: 4998 });
        w.notifyStorageChange();
      },
      activation: (w) => w.hide(false),
    };
    for (const order of permutations(Object.keys(events))) {
      await t.test(order.join(' → '), async () => {
        let finishRequest;
        const initial = { provider: 'google', firstSeen: 4996, lastSeen: 4996 };
        const w = saveCardPage({
          observation: initial,
          send: () => new Promise((resolve) => { finishRequest = resolve; })
        });
        w.coordinator.start();
        await settle();
        w.hide(true);
        for (const event of order) events[event](w);
        w.setObservation(current);
        const initialRequest = { ...request, observation: initial };
        const currentRequest = { ...request, observation: current };
        assert.deepEqual(w.requests, [initialRequest]);
        finishRequest(unavailable);
        await settle();
        assert.deepEqual(w.requests, [initialRequest, currentRequest]);
        assert.deepEqual(w.coordinator.handleMessage({ ...show, observation: current }, worker),
          { type: 'socialSaveCardMounted', cardId: 'one' });
        finishRequest({ type: 'socialSaveCardMounted' });
        await settle();
        assert.deepEqual(w.requests, [initialRequest, currentRequest]);
      });
    }
  });
}

test('a late retry cannot request a removed observation', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await settle();
  w.hide(true);
  w.notifyStorageChange();
  w.setObservation(undefined);
  deliverSaveCardRetry(w, landingObservation);
  w.hide(false);
  await settle();
  assert.deepEqual(w.requests, [request]);
});

test('hiding during the storage read defers the request until the next activation', async () => {
  let finishRead;
  const w = saveCardPage({
    hidden: true,
    read: (sample) => finishRead ? Promise.resolve(sample) : new Promise((resolve) => {
      finishRead = () => resolve(sample);
    }),
  });
  w.coordinator.start();
  w.hide(false);
  w.hide(true);
  w.setObservation(equalTimeObservation);
  finishRead();
  await settle();
  assert.deepEqual(w.requests, []);
  w.hide(false);
  await Promise.resolve();
  assert.deepEqual(w.requests, [{ ...request, observation: equalTimeObservation }]);
  assert.equal(w.coordinator.handleMessage({ ...show, observation: equalTimeObservation }, worker)?.type,
    'socialSaveCardMounted');
});

for (const timing of ['before', 'after']) {
  test(`returning ${timing} the hidden show refusal settles retries the held native lookup`, async () => {
    let finishRequest;
    let reads = 0;
    const w = saveCardPage({
      read: async (sample) => { reads++; return sample; },
      send: () => new Promise((resolve) => { finishRequest = resolve; }),
    });
    w.coordinator.start();
    await settle();
    assert.deepEqual(w.requests, [request]);
    w.hide(true);
    assert.equal(w.coordinator.handleMessage(show, worker), undefined);
    assert.deepEqual(w.shown, []);
    if (timing === 'before') w.hide(false);
    finishRequest(unavailable);
    await settle();
    if (timing === 'after') w.hide(false);
    await settle();

    assert.equal(reads, 2);
    assert.deepEqual(w.requests, [request, request]);
    const freshShow = { ...show, cardId: 'two' };
    assert.deepEqual(w.coordinator.handleMessage(freshShow, worker),
      { type: 'socialSaveCardMounted', cardId: 'two' });
    finishRequest({ type: 'socialSaveCardMounted' });
    await settle();
    assert.deepEqual(w.shown, [freshShow]);
    assert.equal(w.requests.length, 2);
  });
}

test('a late retry in a visible page reads the replacement from storage', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await settle();
  w.setObservation(equalTimeObservation);
  deliverSaveCardRetry(w, landingObservation);
  await Promise.resolve();
  assert.deepEqual(w.requests, [request, { ...request, observation: equalTimeObservation }]);
});

test('a duplicate storage notice leaves the current worker retry queued', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await settle();
  w.notifyStorageChange();
  await Promise.resolve();
  w.hide(true);
  deliverSaveCardRetry(w);
  w.notifyStorageChange();
  await settle();
  w.hide(false);
  await settle();
  assert.deepEqual(w.requests, [request, request, request]);
});

for (const [kind, changeOnFocus] of [['passkey'], ['autofill'], ['autofill', 'route'], ['autofill', 'form']]) {
  const name = changeOnFocus
    ? `runtime autofill refuses to mount after a ${changeOnFocus} change during focus restoration`
    : `runtime ${kind} preemption restores the page focus when the winning sheet closes`;
  test(name, async () => {
    const h = sheetHarness((env) => env);
    const { document, prior } = h;
    const createElement = document.createElement;
    const supportFixtureSelectors = (node) => {
      const query = node.querySelectorAll.bind(node);
      node.querySelectorAll = (selector) => query(selector.replaceAll('" i]', '"]'));
    };
    supportFixtureSelectors(document);
    document.createElement = (tag) => {
      const node = Object.assign(createElement(tag), { dataset: {} });
      if (tag === 'form') supportFixtureSelectors(node);
      if (tag === 'input' || tag === 'button') {
        const bounds = node.getBoundingClientRect;
        node.getBoundingClientRect = () => ({ ...bounds(), left: 20, top: 40 });
      }
      return node;
    };
    const window = document.defaultView;
    window.top = window;
    window.performance.timeOrigin = 5000;
    window.navigation = document.createElement('div');
    const location = new URL(pageUrl);
    const now = 6000;
    const fixtureController = (controller) => ({
      createController: (env) => controller({ ...env, now: () => now })
    });
    const requests = [];
    let receive;
    const content = require.resolve('../content.js');
    const passkey = {
      type: 'passkeySheetShow', kind: 'get', requestId: 1, sheetId: 'passkey',
      originUrl: origin, rpId: 'shop.example',
      matches: [{ id: 'login', title: 'Login', username: 'alice' }],
      approvalCutoffMs: 65_000, deadlineMs: 66_000
    };
    const offer = {
      type: 'autofillOfferShow', sheetId: 'offer', pageUrl, origin, hostname: 'shop.example',
      deadlineMs: 66_000, rows: [{ selectionId: 'login', title: 'Login', username: 'alice' }]
    };
    if (kind === 'autofill') {
      const form = document.createElement('form');
      form.setAttribute('method', 'post');
      for (const [name, type, autocomplete] of [['username', 'text', 'username'], ['pass', 'password', 'current-password']]) {
        const input = document.createElement('input');
        input.setAttribute('name', name);
        input.setAttribute('type', type);
        input.setAttribute('autocomplete', autocomplete);
        form.appendChild(input);
      }
      const submit = document.createElement('button');
      submit.setAttribute('type', 'submit');
      submit.textContent = 'Sign in';
      form.appendChild(submit);
      document.body.appendChild(form);
    }
    const load = createRequire(content);
    runInNewContext(readFileSync(content, 'utf8'), {
      require(path) {
        const api = load(path);
        return path === './shared/form-detection.js'
          ? { ...api, findLoginForm: (root) => root ? api.findLoginForm(root) : null } : api;
      },
      window, document, URL, location,
      Date: class extends Date { static now() { return now; } },
      setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
      requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame,
      MutationObserver: class { observe() {} disconnect() {} },
      mypassSocialSaveSheet: fixtureController(createSocialSaveSheet),
      mypassPasskeySheet: fixtureController(require('../shared/passkey-sheet.js').createController),
      mypassAutofillOfferSheet: fixtureController(require('../shared/autofill-offer-sheet.js').createController),
      mypassAutofillOfferEdits: require('../autofill-offer-edits.js').watchAutofillOfferEdits(document),
      chrome: {
        runtime: {
          id: worker.id, getURL: (file) => 'chrome-extension://mypass/' + file,
          onMessage: { addListener: (listener) => { receive = listener; } },
          sendMessage(message) { requests.push(message.type); },
        },
        storage: { local: { get: (keys, callback) => callback(keys.includes('socialSignInUnconfirmed')
          ? { socialSignInUnconfirmed: { 'shop.example': landingObservation } } : {}) } }
      }
    });
    const deliver = (message, sender = worker) => {
      let reply;
      receive(message, sender, (response) => { reply = response; });
      return reply?.type;
    };
    await Promise.resolve();
    assert.ok(requests.includes('socialSaveCardRequest'));
    assert.equal(deliver(show), 'socialSaveCardMounted');
    const socialHost = h.host;
    h.button('save').focus();
    assert.equal(document.activeElement, socialHost);
    const winner = kind === 'passkey' ? passkey : offer;
    assert.equal(deliver(winner, { ...worker, url: 'wrong' }), undefined);
    assert.equal(deliver(kind === 'passkey' ? { ...winner, deadlineMs: now } : { ...winner, pageUrl: origin + '/stale' }),
      kind === 'passkey' ? 'passkeySheetUnavailable' : 'autofillOfferUnavailable');
    assert.equal(document.activeElement, socialHost);
    assert.equal(socialHost.isConnected, true);
    if (changeOnFocus) {
      const restoreFocus = prior.focus.bind(prior);
      let restored = false;
      prior.focus = () => {
        restoreFocus();
        restored = true;
        if (changeOnFocus === 'route') {
          location.pathname = '/other';
          window.navigation.dispatchEvent(sheetEvent('currententrychange'));
        } else {
          document.querySelector('input[type="password"]').value = 'already typed';
        }
      };
      const reply = deliver(winner);
      assert.equal(restored, true);
      assert.equal(socialHost.isConnected, false);
      if (changeOnFocus === 'route') h.elapsed(61_000, { runFrames: false });
      assert.equal(reply, 'autofillOfferUnavailable');
      assert.equal(h.host.isConnected, false, 'the refused offer must be detached');
      return;
    }
    assert.equal(deliver(winner),
      kind === 'passkey' ? 'passkeySheetShown' : 'autofillOfferShown');
    assert.equal(socialHost.isConnected, false, 'the worker has sent no dismissal');
    const close = h.shadow.querySelector('button.close');
    close.focus();
    clickSheet(close);
    assert.equal(h.host.isConnected, false);
    assert.equal(document.activeElement === prior, true, 'the winning sheet restores the original page focus');
  });
}

test('OAuth popup return asks once after the initiating page loses and regains focus', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await Promise.resolve();
  assert.deepEqual(w.requests, [request]);
  await settle();
  w.clickProvider();
  assert.equal(w.requests.length, 1);
  w.activate('focus');
  w.activate('blur', false);
  w.activate('focus', false);
  assert.equal(w.requests.length, 1);
  w.activate('blur');
  w.activate('focus', false);
  assert.equal(w.requests.length, 1);
  w.setObservation(popupObservation);
  w.activate('focus');
  w.hide(false);
  w.activate('focus');
  await settle();
  assert.deepEqual(w.requests, [request, popupRequest]);
});

test('an outstanding landing request cannot mount a card after a new click until OAuth returns', async () => {
  let finish;
  const w = saveCardPage({ send: () => new Promise((resolve) => { finish = resolve; }) });
  w.coordinator.start();
  await Promise.resolve();
  w.clickProvider();
  assert.equal(w.coordinator.handleMessage(show, worker), undefined);
  w.activate('blur');
  w.setObservation(popupObservation);
  w.activate('focus');
  assert.equal(w.requests.length, 1);
  finish(unavailable);
  await settle();
  assert.equal(w.requests.length, 2);
  assert.equal(w.coordinator.handleMessage({ ...show, cardId: 'return', observation: popupObservation },
    worker)?.type, 'socialSaveCardMounted');
});

test('hidden landing waits for trusted visible activation and OAuth can return by visibility alone', async () => {
  const w = saveCardPage({ hidden: true });
  w.coordinator.start();
  w.activate('focus');
  w.hide(false, false);
  assert.deepEqual(w.requests, []);
  w.hide(false);
  await Promise.resolve();
  assert.deepEqual(w.requests, [request]);
  await settle();
  w.clickProvider();
  w.hide(true);
  w.setObservation(popupObservation);
  w.hide(false);
  await Promise.resolve();
  assert.deepEqual(w.requests, [request, popupRequest]);
});

test('the same-document trigger ignores frame observations and expires after ten minutes', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await settle();
  w.coordinator.noteProviderClick({ ...clickMessage, source: 'frame' }, 6000);
  w.activate('blur');
  w.activate('focus');
  assert.equal(w.requests.length, 1);
  w.clickProvider();
  w.activate('blur');
  w.advance(600_001);
  w.activate('focus');
  w.setObservation(popupObservation);
  w.notifyStorageChange();
  await settle();
  assert.equal(w.requests.length, 1);
});

for (const trigger of ['landing', 'popup return']) {
  test(`storage wake-ups coalesce while the ${trigger} request is in flight`, async () => {
    let finish;
    const w = saveCardPage({ send: () => new Promise((resolve) => { finish = resolve; }) });
    w.coordinator.start();
    await Promise.resolve();
    if (trigger === 'popup return') {
      finish(unavailable);
      await settle();
      w.clickProvider();
      w.activate('blur');
      w.advance(100);
      w.setObservation(popupObservation);
      w.activate('focus');
      await Promise.resolve();
    }
    const before = [...w.requests];
    const observed = trigger === 'landing' ? equalTimeObservation : popupObservation;
    for (const snapshot of [undefined, { provider: 'github', firstSeen: 5500, lastSeen: 5500 }, observed]) {
      w.setObservation(snapshot);
      w.notifyStorageChange();
    }
    assert.deepEqual(w.requests, before);
    finish(unavailable);
    await settle();
    const followup = { ...(trigger === 'landing' ? request : popupRequest), observation: observed };
    assert.deepEqual(w.requests, [...before, followup]);
    finish(unavailable);
    await settle();
    assert.deepEqual(w.requests, [...before, followup]);
  });
}

test('show and dismiss require the exact worker, a live route and a fresh card ID', async () => {
  const w = saveCardPage();
  const handle = (model, sender = worker) => w.coordinator.handleMessage(model, sender);
  assert.equal(handle(show), undefined, 'no request authorized this show');
  w.coordinator.start();
  assert.equal(handle(show), undefined, 'reading storage has not authorized a show');
  await Promise.resolve();
  assert.equal(handle(show, { ...worker, url: 'chrome-extension://mypass/popup.html' }), undefined);
  assert.equal(handle(show, { ...worker, tab: { id: 1 } }), undefined);
  assert.equal(handle({ ...show, pageUrl: origin + '/other' }), undefined);
  assert.equal(handle({ ...show, origin: 'https://other.example' }), undefined);
  assert.equal(handle({ ...show, deadlineMs: 6000 }), undefined);
  assert.deepEqual(handle(show), { type: 'socialSaveCardMounted', cardId: 'one' });
  assert.deepEqual(w.shown, [show]);
  handle({ type: 'socialSaveCardDismiss', cardId: 'old', reason: 'locked' });
  handle({ type: 'socialSaveCardDismiss', cardId: 'one' }, { ...worker, url: 'wrong' });
  assert.deepEqual(w.dismissed, []);
  handle({ type: 'socialSaveCardDismiss', cardId: 'one', reason: 'locked' });
  assert.deepEqual(w.dismissed, [{ cardId: 'one', reason: 'locked' }]);
  assert.equal(handle(show), undefined);
  await settle();
  const retry = { type: 'socialSaveCardRetry', pageUrl, origin };
  handle(retry, { ...worker, url: 'wrong' });
  handle({ ...retry, pageUrl: origin + '/other' });
  handle({ ...retry, origin: 'https://other.example' });
  w.coordinator.noteObservationChanged('other.example');
  await settle();
  assert.equal(w.requests.length, 1);
  handle(retry);
  await settle();
  assert.equal(w.requests.length, 2);
});

test('a higher-priority open sheet blocks a social card mount', async () => {
  const w = saveCardPage();
  w.coordinator.start();
  await Promise.resolve();
  w.setHigher();
  assert.equal(w.coordinator.handleMessage(show, worker), undefined);
});

for (const invalidatedBy of ['route', 'pagehide', 'dispose']) {
  test(`${invalidatedBy} discards triggers and pending retries`, async () => {
    let finish;
    const w = saveCardPage({ send: () => new Promise((resolve) => { finish = resolve; }) });
    w.coordinator.start();
    await Promise.resolve();
    w.notifyStorageChange();
    if (invalidatedBy === 'route') {
      w.env.location.href = origin + '/other';
      w.activate('popstate');
      w.env.location.href = pageUrl;
    } else if (invalidatedBy === 'pagehide') {
      w.activate('pagehide');
    } else {
      w.coordinator.dispose();
      assert.equal(w.disposals(), 1);
      assert.equal(w.doc.listeners.length + w.win.listeners.length, 0);
    }
    finish(unavailable);
    await settle();
    deliverSaveCardRetry(w);
    await settle();
    assert.equal(w.requests.length, 1);
    assert.equal(w.coordinator.handleMessage(show, worker), undefined);
  });
}

test('the ring emits only the trusted provider click hook before reporting it', () => {
  const w = world();
  const observed = [];
  w.env.onProviderClick = (message, at) => observed.push([message, at, w.sent.length]);
  social.startPage(w.env);
  w.doc.dispatch('click', { isTrusted: false, target: w.button });
  w.click();
  assert.deepEqual(observed, [[clickMessage, w.env.now(), 1]]);
  assert.deepEqual(w.sent, [{ type: 'getSocialSignIn', url: pageUrl }, clickMessage]);
});

for (const hasButton of [true, false]) {
  test(`successful card Save refreshes the ring ${hasButton ? 'with' : 'without'} a provider button`, async () => {
    const w = world();
    if (!hasButton) w.buttons.length = 0;
    w.replies.push({ type: 'socialSignIn', enabled: true });
    const ring = social.startPage(w.env);
    const h = sheetHarness((env) => {
      const createElement = env.document.createElement;
      env.document.createElement = (tag) => Object.assign(createElement(tag), { dataset: {} });
      return createSocialSaveSheet({ ...env, onObservationChanged: () => ring.refresh() });
    });
    h.controller.show({ ...show, deadlineMs: 60_000 });
    w.replies.push(remembered);
    h.elapsed(500);
    await Promise.resolve();
    clickSheet(h.button('save'));
    await settle();
    assert.deepEqual(w.types(), ['getSocialSignIn', 'getSocialSignIn']);
    assert.equal(ring.snapshot().ringed, hasButton ? w.button : null);
    ring.stop();
    ring.refresh();
    assert.equal(w.sent.length, 2);
  });
}
