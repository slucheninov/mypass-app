// The one-time code of the step after an explicit login fill: the worker's one-use record, the
// field finder and the page side.
const test = require('node:test');
const assert = require('node:assert/strict');

const PAGE = 'https://login.example.test/sign-in';
const NEXT = 'https://login.example.test/code';
const HANDLE = 'totp-v1:nonce:1:uuid';
let settings, native, requests, delivered, topUrl, frameUrl, frameDocument, fillResult, afterNative;
const listeners = {};
const event = (name) => ({ addListener: (listener) => { (listeners[name] ??= []).push(listener); } });
global.chrome = {
  runtime: {
    id: 'mypass', lastError: null, getURL: (path) => 'chrome-extension://mypass/' + path, onMessage: event('message'),
    sendNativeMessage: (_host, message, callback) => { requests.push(message); callback(native(message)); afterNative?.(message); },
  },
  storage: {
    local: {
      get: (keys, callback) => {
        if (settings === null && keys.includes('mypassAutofillSettings')) { chrome.runtime.lastError = { message: 'gone' }; callback(undefined); chrome.runtime.lastError = null; return; }
        callback({ pairingSecret: 'paired', mypassAutofillSettings: settings });
      },
      set: (_values, callback) => callback?.(), remove: (_keys, callback) => callback?.(),
    },
    onChanged: event('storage'),
  },
  tabs: {
    query: (_query, callback) => callback([]),
    sendMessage: (tabId, message, options, callback) => { delivered.push({ tabId, message, options }); callback?.(message.type === 'applyFill' ? fillResult : undefined); },
    onRemoved: event('removed'), onReplaced: event('replaced'),
  },
  webNavigation: {
    getFrame: async ({ frameId }) => ({ url: frameId === 0 ? topUrl : frameUrl, documentId: frameDocument }),
    onCommitted: event('committed'), onHistoryStateUpdated: event('history'), onReferenceFragmentUpdated: event('fragment'),
  },
};
const { parseHtml } = require('./miniDom.js');
const automaticCode = require('../shared/automatic-code.js');
const formDetection = require('../shared/form-detection.js');
const otpBoxes = require('../shared/otp-boxes.js');
const background = require('../background.js');

const fire = (name, ...args) => listeners[name].forEach((listener) => listener(...args));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sender = (url = PAGE, extra = {}) => ({ id: 'mypass', tab: { id: 7 }, frameId: 0, documentId: 'doc', url, origin: new URL(url).origin, ...extra });
const ask = (message, from) => new Promise((resolve) => background.handleRuntimeMessage(message, from, resolve));
const claim = (url = NEXT, extra) => {
  if (extra?.frameId) frameUrl = url;
  else topUrl = url;
  return ask({ type: 'claimAutomaticCode' }, sender(url, extra));
};
const codeRequests = () => requests.filter(({ type }) => type === 'getAutomaticTotp');

async function loginFill(url = PAGE, extra) {
  if (extra?.frameId) frameUrl = url;
  else topUrl = url;
  const reply = await ask({ type: 'fillCredential', id: 'entry', url }, sender(url, extra));
  await tick();
  return reply;
}

test.beforeEach(() => {
  settings = {};
  requests = [];
  delivered = [];
  topUrl = NEXT;
  frameUrl = NEXT;
  frameDocument = 'doc';
  fillResult = { passwordWritten: true };
  afterNative = null;
  native = (message) => (message.type === 'fillCredential'
    ? { type: 'credential', username: 'lab', password: 'pw', totp: '111111', totpHandle: HANDLE }
    : message.type === 'getAutomaticTotp' ? { type: 'totp', code: '654321' } : { type: 'ok' });
  background.automaticCodes.clear();
});

test('a login fill lets the next page of the tab have one code', async () => {
  const reply = await loginFill();
  assert.equal(JSON.stringify([reply, delivered]).includes(HANDLE), false, 'the handle never leaves the worker');
  assert.deepEqual(await claim(), { type: 'automaticCode', code: '654321' });
  assert.deepEqual(codeRequests(), [{ type: 'getAutomaticTotp', id: HANDLE, url: NEXT, pairing: 'paired' }]);
  assert.deepEqual(await claim(), { type: 'none' }, 'one use');
  assert.equal(codeRequests().length, 1);
});

test('choosing the login for a code field starts no wait and ends one', async () => {
  await loginFill();
  await ask({ type: 'fillCredential', id: 'entry', url: PAGE, codeOnly: true, inlineRequestId: 1 }, sender());
  assert.equal(Object.hasOwn(requests.at(-1), 'codeOnly'), false, 'the bridge does not see the field kind');
  await tick();
  assert.deepEqual(await claim(), { type: 'none' });
});

test('nothing is asked for without a fill, for another tab, or from an unusable sender', async () => {
  assert.deepEqual(await claim(), { type: 'none' });
  await loginFill();
  assert.deepEqual(await claim(NEXT, { tab: { id: 8 } }), { type: 'none' });
  assert.deepEqual(await claim(NEXT, { documentId: undefined }), { type: 'none' });
  assert.deepEqual(await claim(NEXT, { documentLifecycle: 'prerender' }), { type: 'none' });
  assert.deepEqual(await claim(NEXT, { origin: 'https://evil.test' }), { type: 'none' });
  assert.deepEqual(await claim(NEXT, { id: 'other' }), { type: 'none' });
  assert.equal(codeRequests().length, 0);
  assert.equal((await claim()).type, 'automaticCode', 'refused senders do not use the record up');
});

test('only the frame of the login gets the code, within the top origin', async () => {
  await loginFill();
  topUrl = 'https://shop.test/';
  assert.deepEqual(await claim(NEXT, { frameId: 3 }), { type: 'none' });
  topUrl = NEXT;
  assert.deepEqual(await claim(NEXT, { frameId: 3 }), { type: 'none' });
  assert.equal((await claim()).type, 'automaticCode');
  topUrl = PAGE;
  await loginFill(PAGE, { frameId: 3 });
  assert.deepEqual(await claim(), { type: 'none' });
  assert.equal((await claim(NEXT, { frameId: 3 })).type, 'automaticCode');
  topUrl = 'https://shop.test/';
  await loginFill(PAGE, { frameId: 3 });
  assert.deepEqual(await claim(), { type: 'none' }, 'a login filled into a foreign frame arms nothing');
});

test('lock, unpairing, tab close, leaving the site and the setting end the wait', async () => {
  const endings = {
    locked: async () => { native = () => ({ type: 'locked' }); await ask({ type: 'getCredentials', url: PAGE }, sender()); },
    'pairing refused': async () => { native = () => ({ type: 'pairingRequired' }); await ask({ type: 'getCredentials', url: PAGE }, sender()); },
    'app gone': async () => { native = () => ({ type: 'error', code: 'app_not_running' }); await ask({ type: 'getCredentials', url: PAGE }, sender()); },
    'pairing changed': () => fire('storage', { pairingSecret: { oldValue: 'paired' } }, 'local'),
    'setting off': () => fire('storage', { mypassAutofillSettings: { newValue: { fillOneTimeCodes: false } } }, 'local'),
    'tab closed': () => fire('removed', 7),
    'tab replaced': () => fire('replaced', 9, 7),
    'another site': () => fire('committed', { tabId: 7, frameId: 0, url: 'https://other.test/', documentId: 'x' }),
    'plain http': () => fire('committed', { tabId: 7, frameId: 0, url: 'http://login.example.test/code', documentId: 'x' }),
  };
  const reply = native;
  for (const [name, end] of Object.entries(endings)) {
    native = reply;
    await loginFill();
    await end();
    native = reply;
    assert.deepEqual(await claim(), { type: 'none' }, name);
  }
  await loginFill();
  fire('committed', { tabId: 7, frameId: 0, url: NEXT, documentId: 'x' });
  fire('committed', { tabId: 7, frameId: 4, url: 'https://ads.test/', documentId: 'y' });
  assert.equal((await claim()).type, 'automaticCode', 'the same site and its subframes keep it');
});

test('the setting is read closed: off or unreadable means no code', async () => {
  for (const value of [{ fillOneTimeCodes: false }, null]) {
    settings = value;
    await loginFill();
    settings = {};
    assert.deepEqual(await claim(), { type: 'none' });
    await loginFill();
    settings = value;
    assert.deepEqual(await claim(), { type: 'none' });
    settings = {};
  }
  assert.equal(codeRequests().length, 0);
});

test('a lock seen while the code request is in flight, or an odd reply, gives nothing', async () => {
  const fill = native;
  for (const answer of [() => { background.automaticCodes.clear(); return { type: 'totp', code: '654321' }; },
    () => ({ type: 'locked' }), () => ({ type: 'error', message: 'not_found' }), () => ({ type: 'totp', code: '<b>' })]) {
    native = fill;
    await loginFill();
    native = answer;
    assert.deepEqual(await claim(), { type: 'none' });
    native = fill;
    assert.deepEqual(await claim(), { type: 'none' }, 'a failed try is the one use');
  }
});

test('a username-only or undelivered fill does not authorize an automatic code', async () => {
  for (const result of [{ usernameWritten: true }, undefined]) {
    fillResult = result;
    await loginFill();
    assert.deepEqual(await claim(), { type: 'none' });
  }
  assert.equal(codeRequests().length, 0);
});

test('navigation or tab closure during a native reply prevents delivery', async () => {
  for (const end of [
    () => {
      frameDocument = 'next-document';
      fire('committed', { tabId: 7, frameId: 0, url: NEXT, documentId: frameDocument });
    },
    () => fire('removed', 7),
  ]) {
    frameDocument = 'doc';
    afterNative = null;
    await loginFill();
    afterNative = ({ type }) => { if (type === 'getAutomaticTotp') end(); };
    assert.deepEqual(await claim(), { type: 'none' });
  }
});

test('the wait ends after two minutes and a new fill replaces it', async () => {
  let time = 0;
  const store = automaticCode.createStore({ enabled: async () => true, sameSite: () => true, now: () => time });
  const filled = (handle) => { const reply = { type: 'credential', totpHandle: handle }; store.adopt(reply); return reply; };
  await store.arm(1, filled('a'), PAGE);
  time = automaticCode.WINDOW_MS - 1;
  const first = await store.reserve(1, NEXT);
  assert.equal(first?.handle, 'a');
  first.finish();
  time = 0;
  await store.arm(1, filled('a'), PAGE);
  time = automaticCode.WINDOW_MS;
  assert.equal(await store.reserve(1, NEXT), null);
  await store.arm(1, filled('a'), PAGE);
  await store.arm(1, filled(undefined), PAGE);
  assert.equal(await store.reserve(1, NEXT), null, 'a login without a code ends the earlier wait');
});

const label = (text, attrs, before = '') => `<form>${before}<label for="c">${text}</label><input id="c" ${attrs}></form>`;
const target = (html) => automaticCode.findTarget(parseHtml(html), { formDetection, otpBoxes });

test('only one empty, certain authenticator field is a target', () => {
  assert.ok(target(label('Code', 'autocomplete="one-time-code"')));
  assert.ok(target(label('Authentication code', 'inputmode="numeric" maxlength="6"')));
  assert.ok(target(label('Code', 'autocomplete="one-time-code"', '<p>Open your authenticator app on your phone</p>')));
  assert.ok(target('<form><fieldset><legend>Verification code</legend>' + '<input maxlength="1">'.repeat(6) + '</fieldset></form>'));
  assert.ok(target(label('Authentication code', 'autocomplete="one-time-code"',
    '<label>Backup code<input name="backup"></label><label for="p">Promo code</label><input id="p">')), 'other fields do not speak for it');
  const refused = {
    filled: label('Authentication code', 'value="1"'),
    'a bare code': label('Code', 'inputmode="numeric" maxlength="6"'),
    pin: label('PIN', 'inputmode="numeric" maxlength="6"'),
    voucher: label('Promo code', 'autocomplete="one-time-code"'),
    backup: label('Backup verification code', 'name="otp"'),
    'sent by SMS': label('Verification code', 'autocomplete="one-time-code"', '<p>We sent a code by SMS to +49 *** 12</p>'),
    'sent by email': label('Enter the verification code from your email', 'name="otp"'),
    masked: label('Authentication code', 'type="password"'),
    'off the screen': label('Authentication code', 'data-rect="-9999,0,100,30"'),
    'one pixel': label('Authentication code', 'data-rect="0,0,1,1"'),
    'one box off the screen': '<form><fieldset><legend>Verification code</legend>' + '<input maxlength="1">'.repeat(5)
      + '<input maxlength="1" data-rect="-9999,0,40,30"></fieldset></form>',
    'card code': label('Security code', 'autocomplete="cc-csc"'),
    two: label('Authentication code', 'name="otp"') + '<form><label for="d">Verification code</label><input id="d"></form>',
  };
  for (const [name, html] of Object.entries(refused)) assert.equal(target(html), null, name);
});

function page(html, { enabled = () => true } = {}) {
  const document = parseHtml(html);
  const location = { href: NEXT };
  const sent = [];
  const written = [];
  const pageSide = automaticCode.createPage({
    document, location, enabled, send: (message, reply) => sent.push({ message, reply }),
    find: () => automaticCode.findTarget(document, { formDetection, otpBoxes }),
    write: async (input, code) => { written.push([input.id, code]); input.value = code; },
  });
  return { document, location, sent, written, pageSide };
}
const reply = { type: 'automaticCode', code: '654321' };

test('the page asks once per field and writes only into the same empty field', () => {
  const live = page(label('Authentication code', ''));
  live.pageSide.sweep();
  live.pageSide.sweep();
  assert.deepEqual(live.sent.map(({ message }) => message), [{ type: 'claimAutomaticCode' }]);
  live.sent[0].reply(reply);
  assert.deepEqual(live.written, [['c', '654321']]);
  const changes = {
    typed: ({ document }) => { document.getElementById('c').value = '1'; },
    moved: ({ location }) => { location.href = PAGE; },
    relabelled: ({ document }) => { document.getElementById('c').setAttribute('autocomplete', 'cc-csc'); },
    short: ({ document }) => { document.getElementById('c').setAttribute('maxlength', '4'); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const current = page(label('Authentication code', ''));
    current.pageSide.sweep();
    change(current);
    current.sent[0].reply(reply);
    assert.deepEqual(current.written, [], name);
  }
});

test('a field the user edited, or a user typing elsewhere, is left alone', () => {
  const edited = page(label('Authentication code', ''));
  edited.pageSide.noteEdit({ isTrusted: true, target: edited.document.getElementById('c') });
  edited.pageSide.sweep();
  assert.equal(edited.sent.length, 0);
  const typing = page(label('Authentication code', '', '<label for="n">Note</label><input id="n" value="hello">'));
  typing.document.activeElement = typing.document.getElementById('n');
  typing.pageSide.sweep();
  assert.equal(typing.sent.length, 0);
  const off = page(label('Authentication code', ''), { enabled: () => false });
  off.pageSide.sweep();
  assert.equal(off.sent.length, 0);
});

test('an edit followed by clearing still prevents a delayed automatic write', () => {
  const live = page(label('Authentication code', ''));
  live.pageSide.sweep();
  live.pageSide.noteEdit({ isTrusted: true, target: live.document.getElementById('c') });
  live.sent[0].reply(reply);
  assert.deepEqual(live.written, []);
  live.pageSide.noteLoginFill();
  live.pageSide.sweep();
  assert.equal(live.sent.length, 1);
});

test('a login fill in the page lets a field that was asked for before ask again, but not the one it wrote', () => {
  const live = page(label('Authentication code', ''));
  live.pageSide.sweep();
  live.pageSide.noteLoginFill(live.document.getElementById('c'));
  live.pageSide.sweep();
  assert.equal(live.sent.length, 1);
  live.pageSide.noteLoginFill(null);
  live.pageSide.sweep();
  assert.equal(live.sent.length, 2);
});
