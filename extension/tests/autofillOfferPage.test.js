const assert = require('node:assert/strict');
const test = require('node:test');
const { parseHtml } = require('./miniDom.js');
const { createAutofillOfferPage } = require('../content.js');


const url = 'https://login.example.com/start';
const worker = { id: 'mypass', url: 'chrome-extension://mypass/background-loader.js' };
const model = {
  type: 'autofillOfferShow', sheetId: 'private-sheet', pageUrl: url, origin: new URL(url).origin,
  hostname: new URL(url).hostname, deadlineMs: 2000, rows: [{ selectionId: 'opaque', title: 'Login', username: 'alice' }]
};
const fill = { type: 'applyFill', url, autofillOfferId: model.sheetId,
  username: 'alice', password: 'synthetic-password', totp: '123456' };
const credentialForm = (extra = '', submit = '<button id="submit">Sign in</button>') =>
  '<form id="login"><input name="username"><input id="pass" type="password" autocomplete="current-password">' +
  extra + submit + '</form>';
const otpField = '<input id="otp" type="text" autocomplete="one-time-code">';

function copyInto(document, node) {
  if (node.nodeType === 3) return document.createTextNode(node.textContent);
  const copy = document.createElement(node.tagName);
  for (const [key, val] of node.attrs) copy.setAttribute(key, val);
  for (const child of node.childNodes) copy.appendChild(copyInto(document, child));
  return copy;
}

function fixture(markup = credentialForm(), setup = () => {}, requestReply = () => ({
  type: 'autofillOfferShown', sheetId: model.sheetId
})) {
  const document = parseHtml('<html><body>' + markup + '</body></html>');
  const location = new URL(url);
  const traffic = [];
  const rendered = [];
  let receiveAction;
  let time = 0;
  let passkeyOpen = false;
  assert.equal(typeof createAutofillOfferPage, 'function', 'the offer coordinator handles the page');
  const { watchAutofillOfferEdits } = require('../autofill-offer-edits.js');
  const edits = watchAutofillOfferEdits(document);
  setup(document);
  const page = createAutofillOfferPage({
    document, location, edits, workerId: 'mypass', workerUrl: worker.url,
    now: () => time, passkeyIsOpen: () => passkeyOpen,
    makeSheet(send) {
      receiveAction = send;
      return {
        show(value) { rendered.push(value); return true; },
        dismiss({ sheetId }) { rendered.push({ dismiss: sheetId }); },
        dispose() {}
      };
    },
    async send(message) {
      traffic.push(message);
      if (message.action === 'signIn') return { type: 'autofillOfferFillSent' };
      if (message.action === 'never') return { type: 'autofillOfferNeverFailed' };
      return requestReply();
    }
  });
  const el = (selector) => document.querySelector(selector);
  return {
    document, location, page, traffic, rendered, el,
    advance(value) { time += value; },
    passkey(value) { passkeyOpen = value; },
    message(message, sender = worker) { return page.handleMessage(message, sender); },
    show(message = model, sender = worker) { return page.handleMessage(message, sender); },
    act(action, extra = {}) {
      return receiveAction({ type: 'autofillOfferAction', sheetId: model.sheetId, action,
        ...(action === 'signIn' && { selectionId: 'opaque' }), ...extra });
    },
    enter(control, value, isTrusted = true) {
      control.value = value;
      control.dispatchEvent({ type: 'input', isTrusted, bubbles: true });
    },
    replace(control) {
      const replacement = document.createElement(control.tagName);
      for (const [key, val] of control.attrs) replacement.setAttribute(key, val);
      control.parentNode.appendChild(replacement);
      control.remove();
      return replacement;
    }
  };
}

test('the first availability refusal retries once on a trusted focus or visible event', async () => {
  for (const eventType of ['focus', 'visibilitychange']) {
    const h = fixture(credentialForm(), () => {}, () => ({ type: 'autofillOfferNotNow' }));
    h.page.sweep();
    h.document.hidden = true;
    h.page.onAvailability({ type: 'visibilitychange', isTrusted: true });
    await new Promise(setImmediate);
    h.document.hidden = false;
    h.page.sweep();
    h.page.onAvailability({ type: eventType, isTrusted: false });
    h.document.hidden = true;
    h.page.onAvailability({ type: 'visibilitychange', isTrusted: true });
    assert.equal(h.traffic.length, 1);
    h.document.hidden = false;
    h.page.onAvailability({ type: eventType, isTrusted: true });
    await new Promise(setImmediate);
    h.page.onAvailability({ type: eventType, isTrusted: true });
    assert.deepEqual(h.traffic, Array(2).fill({ type: 'autofillOfferRequest' }));
  }
});

test('a deferred offer cannot retry on a new route or after its form changes', async () => {
  for (const invalidate of [
    (h) => { h.location.pathname = '/other'; h.page.routeChanged(); h.location.pathname = '/start'; },
    (h) => h.replace(h.el('#pass')),
    (h) => { h.el('#pass').value = 'prefilled'; },
    (h) => h.enter(h.el('#pass'), 'typed')
  ]) {
    const h = fixture(credentialForm(), () => {}, () => ({ type: 'autofillOfferNotNow' }));
    h.page.sweep();
    await new Promise(setImmediate);
    invalidate(h);
    h.page.onAvailability({ type: 'focus', isTrusted: true });
    assert.equal(h.traffic.length, 1);
  }
});

test('only the pending offer watches attributes, and retirement disconnects its observer', () => {
  let observer;
  const h = fixture('', (doc) => {
    doc.defaultView.MutationObserver = class {
      constructor(callback) { Object.assign(this, { callback }); observer = this; }
      observe(_target, options) { this.options = options; }
      disconnect() { this.options = null; }
    };
  });
  h.page.sweep();
  assert.equal(observer, undefined);
  const form = parseHtml('<html><body>' + credentialForm() + '</body></html>').body.children[0];
  h.document.body.appendChild(copyInto(h.document, form));
  h.page.sweep();
  assert.ok(observer.options.attributeFilter.includes('style'));
  assert.equal(h.show().type, 'autofillOfferShown');
  h.el('#pass').setAttribute('disabled', '');
  observer.callback([{ type: 'attributes', target: h.el('#pass'), attributeName: 'disabled' }]);
  assert.equal(observer.options, null);
  assert.deepEqual(h.rendered, [model, { dismiss: model.sheetId }]);
  h.page.sweep();
  assert.equal(observer.options, null);
});

test('initial scan requests summaries only and authenticates a fresh show', async () => {
  const h = fixture(credentialForm(otpField));
  h.page.sweep();
  h.page.sweep();
  assert.deepEqual(h.traffic, [{ type: 'autofillOfferRequest' }]);
  assert.equal(h.show(model, { ...worker, url: 'chrome-extension://mypass/popup.html' }), undefined);
  assert.equal(h.show(model, { ...worker, tab: { id: 1 } }), undefined);
  assert.equal(h.show({ ...model, pageUrl: url + '?stale' }).type, 'autofillOfferUnavailable');
  assert.equal(h.show({ ...model, origin: 'https://wrong.example' }).type, 'autofillOfferUnavailable');
  assert.equal(h.show().type, 'autofillOfferShown');
  assert.deepEqual(h.rendered, [model]);
  assert.equal(h.el('#pass').value, '');
  assert.equal(h.message(fill), undefined);
  assert.equal(h.el('#pass').value, '');
  await h.act('dismiss');
  h.page.sweep();
  assert.equal(h.traffic.filter((item) => item.type === 'autofillOfferRequest').length, 1);
});

test('a late first SPA form can qualify, then route changes, pagehide and dismissal retire the attempt', () => {
  for (const retire of [
    (h) => { h.location.pathname = '/other'; h.page.routeChanged(); h.location.pathname = '/start'; },
    (h) => h.page.retire(),
    (h) => h.message({ type: 'autofillOfferDismiss', sheetId: model.sheetId })
  ]) {
    const h = fixture('<div id="mount"></div>');
    h.page.sweep();
    assert.deepEqual(h.traffic, []);
    const lateForm = parseHtml('<html><body>' + credentialForm() + '</body></html>').body.children[0];
    h.document.body.appendChild(copyInto(h.document, lateForm));
    h.page.sweep();
    assert.deepEqual(h.traffic, [{ type: 'autofillOfferRequest' }]);
    retire(h);
    h.page.sweep();
    assert.equal(h.show().type, 'autofillOfferUnavailable');
    assert.equal(h.traffic.length, 1);
  }
});

test('trusted edits survive clearing and field replacement; prefills rule out a form', () => {
  for (const timing of ['early', 'pending', 'shown']) {
    const h = fixture();
    if (timing !== 'early') h.page.sweep();
    if (timing === 'shown') assert.equal(h.show().type, 'autofillOfferShown');
    const username = h.el('input[name="username"]');
    h.enter(username, 'edited');
    h.enter(username, '');
    h.replace(username);
    h.page.sweep();
    if (timing === 'early') assert.deepEqual(h.traffic, []);
    else assert.equal(h.show().type, 'autofillOfferUnavailable');
  }
  const early = fixture(credentialForm(), (doc) => {
    const input = doc.querySelector('#pass');
    input.dispatchEvent({ type: 'input', isTrusted: true, bubbles: true });
  });
  early.page.sweep();
  assert.deepEqual(early.traffic, []);
  const prefilled = fixture();
  prefilled.el('#pass').value = 'existing value';
  prefilled.page.sweep();
  assert.deepEqual(prefilled.traffic, []);
});

test('only an unambiguous supported native form starts an offer', () => {
  for (const markup of [
    '<input type="password"><button>Go</button>',
    '<form><input autocomplete="username"><button>Next</button></form>',
    '<form>' + otpField + '<button>Next</button></form>',
    '<form><input type="password" autocomplete="new-password"><button>Register</button></form>',
    '<form><input type="password"><button>Create an account</button></form>',
    credentialForm('<input type="password" autocomplete="new-password">'),
    credentialForm('<input type="text" autocomplete="new-password">'),
    '<form><input type="password" autocomplete="one-time-code"><button>Next</button></form>',
    credentialForm() + '<form><input type="password"><button>Other</button></form>',
    credentialForm(otpField + '<input autocomplete="one-time-code">'),
    credentialForm('<input autocomplete="one-time-code" disabled>'),
    credentialForm('', '<button type="button">Script-only</button>'),
    '<form><input type="password" style="visibility:hidden"><button>Sign in</button></form>'
  ]) {
    const h = fixture(markup);
    h.page.sweep();
    assert.deepEqual(h.traffic, [], markup);
  }
});

test('approved fill stays on the exact form and submits once even when ordinary autoSubmit is off', async () => {
  const h = fixture('<form><input id="decoy" autocomplete="username"><input id="decoy-otp" autocomplete="one-time-code"></form>'
    + credentialForm(otpField, '<button id="submit" disabled>Sign in</button>'));
  const calls = [];
  h.el('#submit').click = () => calls.push([
    h.el('#pass').value, h.el('#otp').value, h.el('input[name="username"]').value
  ]);
  h.el('#pass').addEventListener('input', () => { h.el('#submit').disabled = false; });
  h.page.sweep();
  h.show();
  await h.act('signIn');
  h.message({ ...fill, autofillOfferId: 'invalid' });
  h.message({ ...fill, url: url + '?old' });
  h.message(fill, { ...worker, id: 'other' });
  assert.equal(h.el('#pass').value, '');
  h.message(fill);
  h.message(fill);
  assert.deepEqual(calls, [[fill.password, fill.totp, fill.username]]);
  assert.equal(h.el('#decoy').value, '');
  assert.equal(h.el('#decoy-otp').value, '');
});

test('no code, a disabled button, or an unsuitable destination leaves manual completion', async () => {
  for (const [extra, submit, base, totp] of [
    [otpField, '<button id="submit">Sign in</button>', '', null],
    ['', '<button id="submit" disabled>Sign in</button>', '', '123456'],
    ['', '<button id="submit" formaction="https://elsewhere.example/">Sign in</button>', '', '123456'],
    ['', '<button id="submit" formtarget="_blank">Sign in</button>', '', '123456'],
    ['', '<button id="submit">Sign in</button>', '<base target="_blank">', '123456'],
    ['', '<button id="submit" formaction="http://login.example.com/">Sign in</button>', '', '123456']
  ]) {
    const h = fixture(base + credentialForm(extra, submit));
    h.el('#submit').click = () => assert.fail('must leave submission to the user');
    h.page.sweep();
    assert.equal(h.show().type, 'autofillOfferShown');
    await h.act('signIn');
    h.message({ ...fill, totp });
    assert.equal(h.el('#pass').value, fill.password);
  }
});

test('replaced controls, edits after consent, route invalidation and expiry cancel a pending write', async () => {
  for (const invalidate of [
    (h) => h.replace(h.el('#pass')),
    (h) => h.el('#submit').remove(),
    (h) => h.enter(h.el('#pass'), ''),
    (h) => { h.location.pathname = '/next'; },
    (h) => h.page.retire(),
    (h) => h.advance(model.deadlineMs),
    (h) => h.message({ type: 'autofillOfferDismiss', sheetId: model.sheetId })
  ]) {
    const h = fixture();
    h.page.sweep();
    h.show();
    await h.act('signIn');
    invalidate(h);
    h.message(fill);
    assert.equal(h.el('#pass').value, '');
  }
});

test('a synchronous setter handler cannot redirect later writes or submission', async () => {
  const h = fixture(credentialForm(otpField));
  h.el('input[name="username"]').addEventListener('input', () => h.replace(h.el('#pass')));
  h.el('#submit').click = () => assert.fail('form changed during a write');
  h.page.sweep();
  h.show();
  await h.act('signIn');
  h.message(fill);
  assert.equal(h.el('input[name="username"]').value, 'alice');
  assert.equal(h.el('#pass').value, '');
  assert.equal(h.el('#otp').value, '');

  const changedAction = fixture(credentialForm(otpField));
  changedAction.el('#pass').addEventListener('input', () => changedAction.el('#submit').setAttribute('formaction', '/new'));
  changedAction.el('#submit').click = () => assert.fail('submission destination changed during a write');
  changedAction.page.sweep();
  changedAction.show();
  await changedAction.act('signIn');
  changedAction.message(fill);
  assert.equal(changedAction.el('#otp').value, '');
});

test('passkey UI keeps priority before a show and after a click', async () => {
  const h = fixture();
  h.page.sweep();
  h.passkey(true);
  assert.equal(h.show().type, 'autofillOfferUnavailable');

  const pending = fixture();
  pending.page.sweep();
  pending.show();
  await pending.act('signIn');
  pending.page.retire();
  pending.passkey(true);
  pending.message(fill);
  assert.equal(pending.el('#pass').value, '');
  assert.deepEqual(pending.rendered, [model, { dismiss: model.sheetId }]);
});
