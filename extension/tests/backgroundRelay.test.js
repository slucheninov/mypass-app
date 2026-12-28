const assert = require('node:assert');
const { test } = require('node:test');

// Minimal chrome stub — background.js registers chrome.runtime.onMessage.addListener at
// module load time (top-level, not inside a conditional), so a global.chrome with at
// least that shape must exist before require(). chrome.webAuthenticationProxy is left
// undefined so the passkey-proxy listener block (guarded by a typeof check) is skipped.
const sentMessages = [];
const queriedTabs = [];
let activeTabQueryResult = [];
let nextSendMessageLastError = null;

function browserEvent() {
  const listeners = [];
  return { addListener: (listener) => listeners.push(listener), fire: (...args) => {
    for (const listener of listeners) listener(...args);
  } };
}

global.chrome = {
  runtime: {
    lastError: null,
    onMessage: { addListener: () => {} }
  },
  webNavigation: { onCommitted: browserEvent(), onHistoryStateUpdated: browserEvent() },
  tabs: {
    onRemoved: browserEvent(),
    onReplaced: browserEvent(),
    query: (opts, cb) => {
      queriedTabs.push(opts);
      cb(activeTabQueryResult);
    },
    // Real chrome.tabs.sendMessage is called either as (tabId, message, callback) — the
    // unscoped, tab-wide broadcast no branch may use any more — or as
    // (tabId, message, options, callback): the sender branch scopes with
    // { frameId, documentId }, the popup branch with { frameId: 0 }. Detect which shape
    // was used by checking whether the 3rd argument is the callback, so a regression back
    // to the 3-arg broadcast records `options: undefined` and fails the assertions below.
    sendMessage: (tabId, message, optionsOrCallback, maybeCallback) => {
      const hasOptions = typeof optionsOrCallback !== 'function';
      const options = hasOptions ? optionsOrCallback : undefined;
      const callback = hasOptions ? maybeCallback : optionsOrCallback;
      sentMessages.push({ tabId, message, options });
      global.chrome.runtime.lastError = nextSendMessageLastError;
      if (callback) callback();
      global.chrome.runtime.lastError = null;
    }
  }
};

const {
  resolveSenderFillTarget, relayFillToActiveTab, hostnameMatches, handleRuntimeMessage,
  handlePasskeyRequest, resetSocialSignInStateForTests,
} = require('../background.js');

// --- resolveSenderFillTarget: the pure branch-selection decision ---------------------

// Content-script sender with a matching origin: target sender.tab.id directly.
{
  const sender = { tab: { id: 42 }, url: 'https://example.com/login' };
  const result = resolveSenderFillTarget(sender, 'https://example.com/');
  assert.deepStrictEqual(result, { tabId: 42, ok: true });
}

// Content-script sender whose origin does NOT match requestUrl: rejected.
{
  const sender = { tab: { id: 42 }, url: 'https://evil.example/login' };
  const result = resolveSenderFillTarget(sender, 'https://example.com/');
  assert.ok(result, 'a content-script sender must still produce a result object');
  assert.strictEqual(result.ok, false, 'mismatched sender origin must not be accepted');
}

// Content-script sender with an empty/absent sender.url: this is the exact failure mode
// that started the original bug (an empty URL silently passing the origin check) — it
// must never pass here either.
{
  const senderEmptyUrl = { tab: { id: 7 }, url: '' };
  const resultEmpty = resolveSenderFillTarget(senderEmptyUrl, 'https://example.com/');
  assert.ok(resultEmpty, 'a content-script sender must still produce a result object');
  assert.strictEqual(resultEmpty.ok, false, 'an empty sender.url must never pass the origin check');

  const senderNoUrl = { tab: { id: 7 } };
  const resultMissing = resolveSenderFillTarget(senderNoUrl, 'https://example.com/');
  assert.ok(resultMissing);
  assert.strictEqual(resultMissing.ok, false, 'an absent sender.url must never pass the origin check');
}

// Popup sender (no sender.tab at all): signal the caller to fall back to the
// active-tab lookup, which is the only path that works for the popup (opening it is the
// gesture that grants activeTab).
{
  assert.strictEqual(resolveSenderFillTarget(undefined, 'https://example.com/'), null);
  assert.strictEqual(resolveSenderFillTarget({}, 'https://example.com/'), null);
  assert.strictEqual(resolveSenderFillTarget({ tab: undefined }, 'https://example.com/'), null);
}

// --- relayFillToActiveTab: end-to-end branch wiring -----------------------------------

// Content-script sender: message goes straight to sender.tab.id, scoped to the exact
// frame/document that asked (frameId/documentId), no chrome.tabs.query. The scoping is
// what closes the TOCTOU window between capturing sender.url and delivering after the
// async native round-trip: a stale documentId simply fails to deliver instead of landing
// in whatever (possibly attacker) document now occupies the tab.
{
  sentMessages.length = 0;
  queriedTabs.length = 0;
  const sender = { tab: { id: 99 }, url: 'https://example.com/login', frameId: 0, documentId: 'doc-abc' };
  relayFillToActiveTab({ username: 'alice', password: 'hunter2', totp: '123456' }, 'https://example.com/', sender);
  assert.strictEqual(queriedTabs.length, 0, 'content-script path must not call chrome.tabs.query');
  assert.strictEqual(sentMessages.length, 1);
  assert.strictEqual(sentMessages[0].tabId, 99);
  assert.deepStrictEqual(sentMessages[0].options, { frameId: 0, documentId: 'doc-abc' },
    'sender-branch delivery must be scoped to the exact frame/document that sent the request');
  // Full applyFill payload, not just `type` — pins field names so a regression in
  // sendApplyFill/sendApplyFillToSender's message shape fails loudly, not silently.
  assert.deepStrictEqual(sentMessages[0].message, {
    type: 'applyFill',
    username: 'alice',
    password: 'hunter2',
    totp: '123456',
    url: 'https://example.com/'
  });
}

// Content-script sender, but the tab navigated away before delivery: chrome.tabs.sendMessage
// with a stale documentId fails with chrome.runtime.lastError — that is the SUCCESS case
// for this guard (the message correctly did not land in the new document), not a bug, so
// it must not throw.
{
  sentMessages.length = 0;
  nextSendMessageLastError = { message: 'No tab with id: 99, or frame no longer exists.' };
  const sender = { tab: { id: 99 }, url: 'https://example.com/login', frameId: 0, documentId: 'doc-stale' };
  assert.doesNotThrow(() => {
    relayFillToActiveTab({ username: 'alice', password: 'hunter2', totp: null }, 'https://example.com/', sender);
  });
  assert.strictEqual(sentMessages.length, 1, 'delivery is still attempted — only the callback observes the error');
  nextSendMessageLastError = null;
}

// Content-script sender with a valid, matching origin but NO documentId: Chrome treats
// an undefined optional property as absent, so {frameId, documentId: undefined} would
// silently degrade chrome.tabs.sendMessage back into the unscoped, tab-wide broadcast
// the scoping exists to prevent — reaching the TOCTOU hole by omission rather than by
// attack. The guard must refuse rather than downgrade: nothing may be sent.
{
  sentMessages.length = 0;
  queriedTabs.length = 0;
  const sender = { tab: { id: 99 }, url: 'https://example.com/login', frameId: 0 }; // documentId omitted
  relayFillToActiveTab({ username: 'u', password: 'p', totp: null }, 'https://example.com/', sender);
  assert.strictEqual(queriedTabs.length, 0);
  assert.strictEqual(sentMessages.length, 0, 'a sender with no documentId must not receive an unscoped delivery');
}

// Content-script sender with a mismatched origin: nothing is sent anywhere.
{
  sentMessages.length = 0;
  queriedTabs.length = 0;
  const sender = { tab: { id: 99 }, url: 'https://evil.example/' };
  relayFillToActiveTab({ username: 'u', password: 'p', totp: null }, 'https://example.com/', sender);
  assert.strictEqual(queriedTabs.length, 0);
  assert.strictEqual(sentMessages.length, 0);
}

// No sender.tab (popup): falls back to chrome.tabs.query({active:true, currentWindow:true}),
// including its own hostnameMatches(requestUrl, activeTab.url) guard — and delivery is
// scoped to the TOP FRAME.
//
// The exact value matters, not merely "some options object was passed". Once content
// scripts run with all_frames: true, every frame in the tab has an applyFill listener, so
// the old unscoped 3-arg call handed the decrypted password to all of them at once; a
// same-hostname subframe passes content.js's hostnameMatches check and fills a field the
// user never chose. The popup can only ever be acting on the top-level document, so
// frameId 0 is the whole permitted audience. Asserting the literal { frameId: 0 } is what
// keeps this test able to catch an accidental re-scoping (to another frame, or back to a
// broadcast) rather than just an accidental un-scoping.
{
  sentMessages.length = 0;
  queriedTabs.length = 0;
  activeTabQueryResult = [{ id: 5, url: 'https://example.com/account' }];
  relayFillToActiveTab({ username: 'u', password: 'p', totp: null }, 'https://example.com/', undefined);
  assert.strictEqual(queriedTabs.length, 1);
  assert.strictEqual(sentMessages.length, 1);
  assert.strictEqual(sentMessages[0].tabId, 5);
  assert.deepStrictEqual(sentMessages[0].options, { frameId: 0 },
    'the popup branch must scope delivery to the top frame — an unscoped send reaches every frame\'s applyFill listener');
}

// Popup path, active tab on a DIFFERENT host than the request: the origin guard must
// reject it and send nothing. Without `if (!hostnameMatches(...)) return;` in the popup
// branch this test fails — see mutation verification in the report.
{
  sentMessages.length = 0;
  queriedTabs.length = 0;
  activeTabQueryResult = [{ id: 5, url: 'https://evil.example/' }];
  relayFillToActiveTab({ username: 'u', password: 'p', totp: null }, 'https://example.com/', undefined);
  assert.strictEqual(queriedTabs.length, 1);
  assert.strictEqual(sentMessages.length, 0, 'a mismatched active-tab host must not receive the credential');
}

// Popup path, active tab url is EMPTY: this is the exact shape that caused the original
// bug (activeTab.url === '' before activeTab was granted) — it must still be rejected on
// this branch, not just on the sender branch.
{
  sentMessages.length = 0;
  queriedTabs.length = 0;
  activeTabQueryResult = [{ id: 5, url: '' }];
  relayFillToActiveTab({ username: 'u', password: 'p', totp: null }, 'https://example.com/', undefined);
  assert.strictEqual(queriedTabs.length, 1);
  assert.strictEqual(sentMessages.length, 0, 'an empty active-tab url must never pass the origin check');
}

// Sanity: hostnameMatches itself still rejects an empty page URL (defense-in-depth check
// this whole fix relies on remains intact).
assert.strictEqual(hostnameMatches('https://example.com/', ''), false);

console.log('background.js: relay target selection OK');

test('inline fill correlation stays in the sending document and never goes to native', async () => {
  const nativeMessages = [];
  chrome.storage = { local: { get: (_keys, reply) => reply({}) } };
  chrome.runtime.sendNativeMessage = (_host, message, reply) => {
    nativeMessages.push(message);
    reply({ type: 'credential', username: 'test-user', password: 'test-password', totp: '123456' });
  };
  const url = 'https://example.com/login';
  const request = { type: 'fillCredential', id: 'entry-a', url, inlineRequestId: 37 };
  const invoke = (sender) => new Promise((resolve) => {
    assert.equal(handleRuntimeMessage(request, sender, resolve), true);
  });
  sentMessages.length = 0;
  queriedTabs.length = 0;
  activeTabQueryResult = [{ id: 5, url }];
  const sender = { tab: { id: 42 }, url, frameId: 3, documentId: 'sending-document' };

  const reply = await invoke(sender);
  assert.equal(reply.inlineRequestId, undefined);
  assert.equal(reply.password, undefined);
  assert.deepEqual(sentMessages, [{
    tabId: 42,
    options: { frameId: 3, documentId: 'sending-document' },
    message: { type: 'applyFill', url, username: 'test-user', password: 'test-password', totp: '123456', inlineRequestId: 37 }
  }]);
  await invoke({});
  assert.equal(sentMessages.length, 1, 'an inline reply without a sender tab has no delivery target');
  assert.deepEqual(queriedTabs, [], 'inline replies never fall back to the active tab');
  const expectedNative = { type: 'fillCredential', id: 'entry-a', url };
  assert.deepEqual(nativeMessages, [expectedNative, expectedNative]);
});

function offerFixture({ host = 'example.com', stored = {}, nativeOffer } = {}) {
  const url = `https://${host}/login`;
  const tab = { id: 101, windowId: 7, url };
  const page = { url, documentId: 'live-doc', documentLifecycle: 'active' };
  const sender = { id: 'mypass', origin: new URL(url).origin, frameId: 0, tab, ...page };
  const native = [];
  const delivered = [];
  const previous = chrome.tabs.sendMessage;
  const qualified = 'offer-v1:bridge:1:private-entry';
  const state = { focused: true, failRead: false, failWrite: false };
  chrome.runtime.id = 'mypass';
  chrome.runtime.getURL = (path) => 'chrome-extension://mypass/' + path;
  chrome.windows = { get: async () => ({ focused: state.focused }) };
  const pages = new Map([[tab.id, page]]);
  chrome.webNavigation.getFrame = async ({ tabId }) => pages.get(tabId);
  activeTabQueryResult = [tab];
  chrome.storage = { local: {
    get(keys, cb) {
      chrome.runtime.lastError = state.failRead && Array.isArray(keys) ? { message: 'private path' } : null;
      cb(stored);
      chrome.runtime.lastError = null;
    },
    set(values, cb) {
      chrome.runtime.lastError = state.failWrite ? { message: 'private path' } : null;
      if (state.holdPreferenceWrite && Object.hasOwn(values, 'autofillOfferEnabled')) {
        state.holdPreferenceWrite(() => { Object.assign(stored, values); cb(); });
        return;
      }
      if (!state.failWrite) Object.assign(stored, values);
      if (state.holdWrite && Object.hasOwn(values, 'autofillOfferNeverHosts')) {
        state.holdWrite(cb);
      } else {
        cb();
      }
      chrome.runtime.lastError = null;
    }
  } };
  const validOffer = {
    type: 'autofillOffer', enabled: true,
    logins: [{ id: qualified, title: '<title>', username: 'alice', password: 'summary-secret' }]
  };
  state.status = { type: 'passkeyProxyStatus', paired: true, unlocked: true };
  state.fill = (reply) => reply({ type: 'credential', username: 'alice', password: 'private', totp: '123456' });
  chrome.runtime.sendNativeMessage = (_host, message, reply) => {
    native.push(message);
    if (message.type === 'getAutofillOffer') {
      if (nativeOffer) nativeOffer(reply, validOffer);
      else reply(validOffer);
    } else if (message.type === 'fillCredential') state.fill(reply);
    else if (message.type === 'getSocialSignIn' && state.social) state.social(reply);
    else if (message.type === 'recordSocialSignIn' && state.confirmSocial) state.confirmSocial(reply);
    else if (message.type === 'passkeyGet' && state.passkey) state.passkey(reply);
    else reply(state.status);
  };
  chrome.tabs.sendMessage = (tabId, message, options, callback) => {
    delivered.push({ tabId, message, options });
    if (callback) callback();
    if (message.type === 'socialSaveCardShow') {
      return Promise.resolve(state.socialAck ? state.socialAck(message)
        : { type: 'socialSaveCardMounted', cardId: message.cardId });
    }
    if (message.type === 'passkeySheetShow') return Promise.resolve();
    if (message.type !== 'autofillOfferShow') return Promise.resolve();
    return Promise.resolve(state.ack ? state.ack(message) : { type: 'autofillOfferShown', sheetId: message.sheetId });
  };
  function invoke(message, from = sender, handler = handleRuntimeMessage) {
    return new Promise((resolve) => {
      if (!handler(message, from, resolve)) resolve(null);
    });
  }
  const shown = (id = tab.id) => delivered.find(({ tabId, message }) =>
    tabId === id && message.type === 'autofillOfferShow')?.message;
  function addPage(id, pageUrl) {
    const other = { ...sender, tab: { ...tab, id, url: pageUrl }, url: pageUrl,
      origin: new URL(pageUrl).origin, documentId: 'live-doc-' + id };
    pages.set(id, { url: other.url, documentId: other.documentId });
    return other;
  }
  return {
    native, delivered, invoke, sender, tab, page, stored, qualified, shown, state, addPage,
    activate: (from) => { activeTabQueryResult = from ? [from.tab] : []; },
    request: (from) => invoke({ type: 'autofillOfferRequest', url: 'https://ignored.invalid' }, from),
    action: (action, from, overrides) => invoke({
      type: 'autofillOfferAction', sheetId: shown().sheetId, action,
      selectionId: shown().rows[0].selectionId, ...overrides
    }, from),
    restore() {
      for (const id of pages.keys()) chrome.tabs.onRemoved.fire(id);
      chrome.tabs.sendMessage = previous;
    }
  };
}

test('a toolbar fill keeps its original tab through a transient window focus loss', async (t) => {
  const f = offerFixture();
  const originalGet = chrome.tabs.get;
  t.after(() => {
    chrome.tabs.get = originalGet;
    f.restore();
  });
  const popup = { id: 'mypass', url: chrome.runtime.getURL('popup.html') };
  const request = { type: 'fillCredential', id: 'ordinary', url: f.sender.url,
    popupTabId: f.tab.id, popupDocumentId: 'live-doc' };
  f.activate(null);
  let active = true;
  chrome.tabs.get = async id => id === f.tab.id ? { ...f.tab, active } : null;

  const reply = await f.invoke(request, popup);
  await new Promise(setImmediate);
  assert.equal(reply.type, 'ok');
  assert.equal(reply.password, undefined);
  assert.deepEqual(f.native, [{ type: 'fillCredential', id: 'ordinary', url: f.sender.url }]);
  assert.deepEqual(f.delivered.map(({ tabId, options }) => ({ tabId, options })), [
    { tabId: f.tab.id, options: { frameId: 0, documentId: 'live-doc' } },
  ]);

  active = false;
  assert.equal((await f.invoke(request, popup)).type, 'error');
  active = true;
  f.page.url = 'https://other.example/login';
  assert.equal((await f.invoke(request, popup)).type, 'error');
  assert.equal(f.native.length, 1, 'inactive and navigated targets must be rejected before native fill');

  f.page.url = f.sender.url;
  f.state.fill = replyToFill => {
    f.page.documentId = 'replacement';
    replyToFill({ type: 'credential', username: 'alice', password: 'private' });
  };
  await f.invoke(request, popup);
  await new Promise(setImmediate);
  assert.equal(f.native.length, 2);
  assert.equal(f.delivered.length, 1, 'a replacement document must not receive the outstanding fill');
});

test('a toolbar fill follows its document through an SPA route change', async (t) => {
  const f = offerFixture();
  t.after(f.restore);
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = async id => id === f.tab.id ? { ...f.tab, active: true } : null;
  t.after(() => { chrome.tabs.get = originalGet; });
  const popup = { id: 'mypass', url: chrome.runtime.getURL('popup.html') };
  const request = { type: 'fillCredential', id: 'ordinary', url: f.sender.url,
    popupTabId: f.tab.id, popupDocumentId: 'live-doc' };
  const routed = f.sender.url + '/password?step=2';

  f.page.url = routed;
  assert.equal((await f.invoke(request, popup)).type, 'ok');
  await new Promise(setImmediate);
  assert.deepEqual(f.native, [{ type: 'fillCredential', id: 'ordinary', url: routed }],
    'the bridge matches the entry against the live URL');
  assert.deepEqual(f.delivered.map(({ options }) => options), [{ frameId: 0, documentId: 'live-doc' }]);
  assert.equal(f.delivered[0].message.url, routed);
  assert.equal(f.delivered[0].message.exactPageUrl, true);

  // The reply only authorizes the route sent to the bridge.
  f.state.fill = (reply) => {
    f.page.url = f.sender.url + '/later';
    reply({ type: 'credential', username: 'alice', password: 'private' });
  };
  assert.equal((await f.invoke(request, popup)).type, 'ok');
  await new Promise(setImmediate);
  assert.equal(f.delivered.length, 1);

  for (const change of [
    { documentId: 'replacement' }, { url: 'https://other.example/login' }, { url: 'http://example.com/login' },
    { documentLifecycle: 'cached' },
  ]) {
    const before = { ...f.page };
    Object.assign(f.page, change);
    assert.equal((await f.invoke(request, popup)).type, 'error', JSON.stringify(change));
    Object.assign(f.page, before);
  }
  assert.equal(f.native.length, 2);
});

test('a toolbar fill needs the opening document even at the same URL', async (t) => {
  const f = offerFixture();
  t.after(f.restore);
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = async id => id === f.tab.id ? { ...f.tab, active: true } : null;
  t.after(() => { chrome.tabs.get = originalGet; });
  const popup = { id: 'mypass', url: chrome.runtime.getURL('popup.html') };
  const request = { type: 'fillCredential', id: 'ordinary', url: f.sender.url,
    popupTabId: f.tab.id, popupDocumentId: 'live-doc' };
  f.page.documentId = 'replacement';
  assert.equal((await f.invoke(request, popup)).type, 'error', 'reloaded at the same URL');
  f.page.documentId = 'live-doc';
  assert.equal((await f.invoke({ ...request, popupDocumentId: undefined }, popup)).type, 'error', 'no document captured');
  assert.equal((await f.invoke({ ...request, popupTabId: f.tab.id + 1 }, popup)).type, 'error', 'different tab');
  assert.deepEqual(f.native, []);
  assert.deepEqual(f.delivered, []);
});

test('offer authorization binds browser sender and the chosen selection before one scoped fill', async (t) => {
  const f = offerFixture();
  t.after(f.restore);
  for (const overrides of [{ frameId: 1 }, { id: 'other' }, { documentId: '' }, { documentId: 'old' },
    { origin: 'https://example.com:444' }, { url: 'https://example.com/old' }]) {
    await f.request({ ...f.sender, ...overrides });
  }
  f.activate(null);
  await f.request();
  f.activate(f.sender);
  f.state.focused = false;
  await f.request();
  f.state.focused = true;
  assert.deepStrictEqual(f.native, []);
  await f.request();
  const shown = f.shown();
  assert.ok(shown);
  assert.equal(shown.pageUrl, f.sender.url);
  assert.deepStrictEqual(f.delivered[0].options, { frameId: 0, documentId: 'live-doc' });
  assert.deepStrictEqual(Object.keys(shown.rows[0]).sort(), ['selectionId', 'title', 'username']);
  assert.ok(!JSON.stringify(shown).includes(f.qualified));
  for (const overrides of [{ frameId: 1 }, { tab: { id: 999 } }, { documentId: 'old' },
    { origin: 'https://example.com:444' }, { url: 'https://example.com/old' }]) {
    await f.action('signIn', { ...f.sender, ...overrides });
  }
  await f.action('signIn', f.sender, { selectionId: 'wrong' });
  await f.invoke({ type: 'fillCredential', id: f.qualified, url: f.sender.url });
  await f.invoke({ type: 'fillCredential', id: 'ordinary', url: f.sender.url, autofillOfferId: shown.sheetId });
  assert.deepStrictEqual(f.native, [{ type: 'getAutofillOffer', url: f.sender.url }]);
  const replies = await Promise.all([
    f.action('signIn', f.sender, { url: 'https://ignored.invalid', id: 'ignored', submit: false }),
    f.action('signIn')
  ]);
  assert.equal(JSON.stringify(replies).includes('private'), false);
  assert.deepStrictEqual(f.native[1], { type: 'fillCredential', url: f.sender.url, id: f.qualified });
  assert.equal(f.native.length, 2);
  assert.deepStrictEqual(f.delivered.filter(({ message }) => message.type === 'applyFill'), [{
    tabId: f.tab.id, options: { frameId: 0, documentId: 'live-doc' },
    message: { type: 'applyFill', url: f.sender.url, autofillOfferId: shown.sheetId,
      username: 'alice', password: 'private', totp: '123456' }
  }]);
});

test('an intact page gets a retryable reply while its tab or window is in the background', async (t) => {
  const f = offerFixture();
  t.after(f.restore);
  f.state.focused = false;
  assert.equal((await f.request()).type, 'autofillOfferNotNow');
  f.state.focused = true;
  f.activate(null);
  assert.equal((await f.request()).type, 'autofillOfferNotNow');
  f.activate(f.addPage(102, f.sender.url));
  assert.equal((await f.request()).type, 'autofillOfferNotNow');
  assert.equal((await f.request({ ...f.sender, documentId: 'stale' })).type, 'autofillOfferUnavailable');
  assert.deepStrictEqual(f.native, []);
  f.activate(f.sender);
  assert.equal((await f.request()).type, 'autofillOfferShown');
});

test('the popup clears both sign-in exception lists and restores the offer', async (t) => {
  const f = offerFixture({ stored: {
    socialSignInNeverAsk: [{ host: 'example.com' }], autofillOfferNeverHosts: ['example.com']
  } });
  t.after(f.restore);
  const message = { type: 'clearSocialSignInNeverAsk' };
  const popup = { id: 'mypass', url: chrome.runtime.getURL('popup.html') };
  assert.equal((await f.request()).type, 'autofillOfferUnavailable');
  assert.equal(await f.invoke(message), null);
  assert.deepStrictEqual(await f.invoke(message, popup), { type: 'ok' });
  assert.deepStrictEqual(f.stored.socialSignInNeverAsk, []);
  assert.deepStrictEqual(f.stored.autofillOfferNeverHosts, []);
  assert.equal((await f.request()).type, 'autofillOfferShown');
});

test('a restarted worker uses the disabled mirror until the native setting can be rechecked', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const f = offerFixture({ stored: { autofillOfferEnabled: false } });
  t.after(f.restore);
  function restart() {
    delete require.cache[require.resolve('../background.js')];
    return require('../background.js').handleRuntimeMessage;
  }
  let handler = restart();
  const request = () => f.invoke({ type: 'autofillOfferRequest' }, f.sender, handler);
  assert.equal((await request()).type, 'autofillOfferUnavailable');
  assert.deepStrictEqual(f.native, []);
  t.mock.timers.tick(60_000);
  handler = restart();
  assert.equal((await request()).type, 'autofillOfferShown');
  assert.deepStrictEqual(f.native, [{ type: 'getAutofillOffer', url: f.sender.url }]);
});

test('a failed legacy preference backfill still gives the disabled mirror one cache interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const f = offerFixture({ stored: { autofillOfferEnabled: false } });
  t.after(f.restore);
  f.state.failWrite = true;
  delete require.cache[require.resolve('../background.js')];
  const { handleRuntimeMessage: handler } = require('../background.js');
  const request = () => f.invoke({ type: 'autofillOfferRequest' }, f.sender, handler);
  assert.equal((await request()).type, 'autofillOfferUnavailable');
  assert.equal(f.stored.autofillOfferCheckedAt, undefined);
  assert.deepStrictEqual(f.native, []);
  t.mock.timers.tick(60_000);
  assert.equal((await request()).type, 'autofillOfferShown');
  assert.deepStrictEqual(f.native, [{ type: 'getAutofillOffer', url: f.sender.url }]);
});

test('a newer disabled preference is reconciled after an older enable write finishes', async (t) => {
  const f = offerFixture({ stored: { autofillOfferEnabled: false, autofillOfferCheckedAt: Date.now() } });
  t.after(f.restore);
  delete require.cache[require.resolve('../background.js')];
  const { handleRuntimeMessage: handler } = require('../background.js');
  const status = (enabled) => {
    f.state.status.offerAutofillSignIn = enabled;
    return f.invoke({ type: 'getPasskeyProxyStatus' }, f.sender, handler);
  };
  let release;
  f.state.holdPreferenceWrite = (finish) => { release = finish; };
  await status(true);
  assert.equal(typeof release, 'function');
  assert.equal(f.stored.autofillOfferEnabled, false);
  await status(false);
  delete f.state.holdPreferenceWrite;
  release();
  await new Promise(setImmediate);
  assert.equal(f.stored.autofillOfferEnabled, false);

  f.state.holdPreferenceWrite = () => assert.fail('an unchanged recent preference should avoid a storage write');
  await status(false);
  await new Promise(setImmediate);
});

test('a late native lookup cannot mount after route, removal, disable, lock or transport failure', async () => {
  for (const invalidate of [
    (f) => chrome.webNavigation.onHistoryStateUpdated.fire({ tabId: f.tab.id, frameId: 0 }),
    (f) => chrome.webNavigation.onCommitted.fire({ tabId: f.tab.id, frameId: 0, documentId: 'other' }),
    (f) => chrome.tabs.onReplaced.fire(999, f.tab.id),
    (f) => chrome.tabs.onRemoved.fire(f.tab.id),
    async (f) => {
      f.state.status.offerAutofillSignIn = false;
      await f.invoke({ type: 'getPasskeyProxyStatus' });
      assert.equal(f.stored.autofillOfferEnabled, false);
    },
    async (f) => {
      f.state.status.unlocked = false;
      await f.invoke({ type: 'getPasskeyProxyStatus' });
    },
    async (f) => {
      f.state.status = { type: 'error', code: 'connection_unavailable' };
      await f.invoke({ type: 'getPasskeyProxyStatus' });
    }
  ]) {
    let finish;
    const f = offerFixture({ nativeOffer(reply, valid) { finish = () => reply(valid); } });
    try {
      await f.invoke({ type: 'getPasskeyProxyStatus' });
      const requesting = f.request();
      await new Promise(setImmediate);
      assert.equal(typeof finish, 'function');
      await invalidate(f);
      finish();
      await requesting;
      assert.equal(f.shown(), undefined);
      assert.notEqual(f.stored.autofillOfferEnabled, true);
      // Reset a recent native off before exercising the next independent trial.
      f.state.status = { type: 'passkeyProxyStatus', paired: true, unlocked: true, offerAutofillSignIn: true };
      await f.invoke({ type: 'getPasskeyProxyStatus' });
    } finally { f.restore(); }
  }
});

test('a pending fill loses delivery authority and a restarted worker cannot claim an old card', async (t) => {
  const f = offerFixture();
  t.after(f.restore);
  await f.request();
  const shown = f.shown();
  delete require.cache[require.resolve('../background.js')];
  const restarted = require('../background.js').handleRuntimeMessage;
  await f.invoke({
    type: 'autofillOfferAction', sheetId: shown.sheetId, action: 'signIn',
    selectionId: shown.rows[0].selectionId
  }, f.sender, restarted);
  assert.equal(f.native.length, 1);
  let finish;
  f.state.fill = (reply) => { finish = () => reply({ type: 'credential', password: 'private' }); };
  const filling = f.action('signIn');
  await new Promise(setImmediate);
  chrome.tabs.onRemoved.fire(f.tab.id);
  finish();
  await filling;
  assert.ok(f.delivered.some(({ message }) => message.type === 'autofillOfferDismiss'));
  assert.ok(!f.delivered.some(({ message }) => message.type === 'applyFill'));
});

test('offer exceptions are exact canonical hosts and storage failures are sanitized', async () => {
  const original = Array.from({ length: 500 }, (_, i) => `host${i}.test`);
  const stored = { autofillOfferNeverHosts: original };
  const f = offerFixture({ host: 'B\u00fccher.Example.:9443', stored });
  try {
    await f.request();
    assert.equal(f.shown().hostname, 'xn--bcher-kva.example');
    const result = await f.action('never', f.sender, { hostname: 'ignored.invalid' });
    assert.equal(result.type, 'autofillOfferNeverSaved');
    assert.deepStrictEqual(stored.autofillOfferNeverHosts, [...original.slice(1), 'xn--bcher-kva.example']);
  } finally { f.restore(); }
  const suppressed = offerFixture({ host: 'xn--bcher-kva.example', stored });
  try {
    await suppressed.request();
    assert.equal(suppressed.native.length, 0);
  } finally { suppressed.restore(); }
  const sibling = offerFixture({ host: 'sibling.xn--bcher-kva.example', stored });
  try {
    sibling.state.failRead = true;
    await sibling.request();
    assert.equal(sibling.native.length, 0);
    sibling.state.failRead = false;
    sibling.stored.autofillOfferNeverHosts = { malformed: true };
    await sibling.request();
    assert.equal(sibling.native.length, 0);
    sibling.stored.autofillOfferNeverHosts = original;
    await sibling.request();
    sibling.state.failWrite = true;
    const result = await sibling.action('never');
    assert.deepStrictEqual(result, { type: 'autofillOfferNeverFailed' });
    assert.equal(sibling.stored.autofillOfferNeverHosts, original);
  } finally { sibling.restore(); }
});

test('a missing acknowledgement retires the record and only native booleans mirror', async (t) => {
  const f = offerFixture();
  t.after(f.restore);
  f.state.status.offerAutofillSignIn = 'true';
  await f.invoke({ type: 'getPasskeyProxyStatus' });
  assert.equal(f.stored.autofillOfferEnabled, undefined);
  f.state.ack = () => ({ type: 'autofillOfferShown', sheetId: 'unrelated' });
  assert.equal((await f.request()).type, 'autofillOfferUnavailable');
  assert.equal((await f.action('signIn')).type, 'autofillOfferUnavailable');
  assert.deepEqual(f.delivered.map(({ message }) => message.type), ['autofillOfferShow', 'autofillOfferDismiss']);
  assert.equal(f.native.filter(({ type }) => type === 'fillCredential').length, 0);
});

test('overlapping exception writes serialize and retire other offers for the exact saved host', async (t) => {
  const f = offerFixture();
  t.after(f.restore);
  const same = f.addPage(102, 'https://example.com/other');
  const sibling = f.addPage(103, 'https://sibling.example.com/login');
  for (const source of [f.sender, same, sibling]) {
    f.activate(source);
    assert.equal((await f.request(source)).type, 'autofillOfferShown');
  }
  let releaseWrite;
  f.state.holdWrite = (release) => { releaseWrite = release; };
  const never = (source) => f.invoke({
    type: 'autofillOfferAction', sheetId: f.shown(source.tab.id).sheetId, action: 'never'
  }, source);
  f.activate(f.sender);
  const first = never(f.sender);
  await new Promise(setImmediate);
  assert.equal(typeof releaseWrite, 'function');
  f.activate(sibling);
  const second = never(sibling);
  await new Promise(setImmediate);
  assert.deepEqual(f.stored.autofillOfferNeverHosts, ['example.com']);
  assert.ok(!f.delivered.some(({ message }) => message.type === 'autofillOfferDismiss'));
  delete f.state.holdWrite;
  releaseWrite();
  assert.equal((await first).type, 'autofillOfferNeverSaved');
  assert.equal((await second).type, 'autofillOfferNeverSaved');
  assert.deepEqual(f.stored.autofillOfferNeverHosts, ['example.com', 'sibling.example.com']);
  assert.deepEqual(f.delivered.filter(({ message }) => message.type === 'autofillOfferDismiss')
    .map(({ tabId }) => tabId), [same.tab.id]);
});

function socialCompetitionFixture(t, options = {}) {
  resetSocialSignInStateForTests();
  const now = Date.now();
  const observation = { provider: 'google', firstSeen: now - 1, lastSeen: now - 1 };
  const f = offerFixture({ ...options, stored: {
    pairingSecret: 'proof',
    socialSignInUnconfirmed: { 'example.com': observation },
  } });
  const reply = {
    type: 'socialSignIn', enabled: true, hasMatchingLogin: false,
    vaultBinding: '75a6b0d1-438b-4d3e-83d9-f4ba22df0df5:42',
  };
  f.state.social = (send) => send(reply);
  const oldProxy = chrome.webAuthenticationProxy;
  const oldAlarms = chrome.alarms;
  const oldAction = chrome.action;
  t.after(() => {
    f.restore();
    resetSocialSignInStateForTests();
    chrome.webAuthenticationProxy = oldProxy;
    chrome.alarms = oldAlarms;
    chrome.action = oldAction;
  });
  return {
    ...f, reply, observation,
    requestCard: (from) => f.invoke({ type: 'socialSaveCardRequest', trigger: { navigationStart: now } }, from),
    shows: () => f.delivered.filter(({ message }) => message.type === 'socialSaveCardShow'),
    retries: () => f.delivered.filter(({ message }) => message.type === 'socialSaveCardRetry'),
    visible: (cardId) => f.invoke({ type: 'socialSaveCardVisible', cardId }),
  };
}

for (const timing of ['before lookup', 'during lookup', 'before visibility']) {
  test(`an autofill reservation parks an unseen social card (${timing})`, async (t) => {
    let finishOffer;
    let finishLookup;
    const f = socialCompetitionFixture(t, {
      nativeOffer(reply, valid) { finishOffer = () => reply(valid); },
    });
    let social;
    if (timing === 'during lookup') {
      f.state.social = (reply) => { finishLookup = () => reply(f.reply); };
      social = f.requestCard();
      await new Promise(setImmediate);
      assert.equal(typeof finishLookup, 'function');
    }
    const mounted = timing === 'before visibility';
    if (mounted) {
      assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardMounted' });
    }
    const offer = f.request();
    await new Promise(setImmediate);
    assert.equal(typeof finishOffer, 'function');
    if (finishLookup) finishLookup();
    if (!mounted) {
      assert.deepStrictEqual(await (social || f.requestCard()), { type: 'socialSaveCardWaiting' });
    }
    const earlierShows = mounted ? 1 : 0;
    assert.equal(f.shows().length, earlierShows);
    if (earlierShows) {
      const { cardId } = f.shows()[0].message;
      assert.deepStrictEqual(await f.visible(cardId), { type: 'socialSaveCardUnavailable' });
      assert.ok(f.delivered.some(({ message }) => message.type === 'socialSaveCardDismiss' && message.cardId === cardId));
    }
    assert.equal(f.retries().length, 0);
    finishOffer();
    await offer;
    await f.action('dismiss');
    await new Promise(setImmediate);
    assert.deepStrictEqual(f.retries(), [{
      tabId: f.tab.id, options: { frameId: 0, documentId: f.sender.documentId },
      message: { type: 'socialSaveCardRetry', pageUrl: f.sender.url, origin: f.sender.origin },
    }]);
    f.state.social = (reply) => reply(f.reply);
    assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardMounted' });
    assert.equal(f.shows().length, earlierShows + 1);
    assert.deepStrictEqual(await f.visible(f.shows().at(-1).message.cardId), { type: 'ok' });
    assert.equal(f.native.filter(({ type }) => type === 'getSocialSignIn').length, timing === 'before lookup' ? 1 : 2);
  });
}

test('preemption during receipt persistence spends the first visible show', async (t) => {
  const f = socialCompetitionFixture(t);
  assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardMounted' });
  const { cardId } = f.shows()[0].message;
  let finishVisibility;
  const { set } = chrome.storage.local;
  chrome.storage.local.set = (values, cb) => {
    if (!finishVisibility && Object.hasOwn(values, 'socialSaveCardShown')) {
      set(values, () => { finishVisibility = cb; });
    } else set(values, cb);
  };
  const visible = f.visible(cardId);
  await new Promise(setImmediate);
  assert.equal(typeof finishVisibility, 'function');
  assert.deepStrictEqual(await f.invoke({ type: 'socialSaveCardAction', cardId, action: 'save' }),
    { type: 'socialSaveCardUnavailable' });

  await f.request();
  assert.ok(f.shown());
  assert.ok(f.delivered.some(({ message }) => message.type === 'socialSaveCardDismiss' && message.cardId === cardId));
  finishVisibility();
  assert.deepStrictEqual(await visible, { type: 'socialSaveCardUnavailable' });
  await f.action('dismiss');
  await new Promise(setImmediate);

  assert.deepStrictEqual(f.stored.socialSaveCardShown, { 'example.com': f.observation });
  assert.deepStrictEqual(f.retries(), []);
  resetSocialSignInStateForTests();
  assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardUnavailable' });
  assert.equal(f.shows().length, 1);
});

test('a preempted social Save receives its own native Locked reply', async (t) => {
  const f = socialCompetitionFixture(t);
  const session = {};
  chrome.storage.session = {
    get: (_keys, cb) => cb({ ...session }),
    set: (values, cb) => { Object.assign(session, values); cb(); },
    remove: (keys, cb) => { for (const key of [].concat(keys)) delete session[key]; cb(); },
  };
  const original = { ...f.stored.socialSignInUnconfirmed['example.com'] };
  assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardMounted' });
  const { cardId } = f.shows()[0].message;
  assert.deepStrictEqual(await f.visible(cardId), { type: 'ok' });

  let finishSave;
  f.state.confirmSocial = (reply) => { finishSave = () => reply({ type: 'locked' }); };
  const saving = f.invoke({ type: 'socialSaveCardAction', cardId, action: 'save' });
  await new Promise(setImmediate);
  assert.equal(typeof finishSave, 'function');
  await f.request();
  assert.ok(f.shown());
  finishSave();
  assert.deepStrictEqual(await saving, { type: 'locked' });
  assert.deepStrictEqual(f.stored.socialSignInUnconfirmed['example.com'], original);
  assert.equal(session.socialSignInConfirmations, undefined);
});

test('a checking passkey target blocks social until it releases the page sheet', async (t) => {
  const f = socialCompetitionFixture(t);
  const session = {};
  chrome.storage.local.remove = (keys, cb) => { for (const key of [].concat(keys)) delete f.stored[key]; cb(); };
  chrome.storage.session = {
    get: (_keys, cb) => cb({ ...session }),
    set: (values, cb) => { Object.assign(session, values); cb(); },
    remove: (keys, cb) => { for (const key of [].concat(keys)) delete session[key]; cb(); },
  };
  chrome.alarms = { create() {}, clear() {} };
  chrome.webAuthenticationProxy = {};
  chrome.action = { openPopup: async () => {} };
  let finishPasskey;
  f.state.passkey = (reply) => {
    finishPasskey = () => reply({ type: 'passkeyGetPending', rpId: 'example.com', matches: [] });
  };
  const passkey = handlePasskeyRequest('get', 301, JSON.stringify({
    extensions: { remoteDesktopClientOverride: { origin: f.sender.origin } },
  }),
    Promise.resolve({ tabId: f.tab.id, frameId: 0, windowId: f.tab.windowId,
      documentId: f.sender.documentId, origin: f.sender.origin }));
  await new Promise(setImmediate);
  assert.equal(typeof finishPasskey, 'function');
  assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardWaiting' });
  assert.equal(f.shows().length, 0);
  assert.equal(f.retries().length, 0);
  finishPasskey();
  await passkey;
  await new Promise(setImmediate);
  assert.equal(f.retries().length, 1);
  assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardMounted' });
  assert.equal(f.shows().length, 1);
});

test('navigation retires a social lookup before its native reply', async (t) => {
  const f = socialCompetitionFixture(t);
  let finish;
  f.state.social = (reply) => { finish = () => reply(f.reply); };
  const requesting = f.requestCard();
  await new Promise(setImmediate);
  assert.equal(typeof finish, 'function');
  chrome.webNavigation.onHistoryStateUpdated.fire({ tabId: f.tab.id, frameId: 0 });
  assert.deepStrictEqual(await requesting, { type: 'socialSaveCardUnavailable' });
  finish();
  await new Promise(setImmediate);
  assert.equal(f.shows().length, 0);
});

test('route changes invalidate a claimed Save before the native-send boundary', async (t) => {
  const f = socialCompetitionFixture(t);
  assert.deepStrictEqual(await f.requestCard(), { type: 'socialSaveCardMounted' });
  const { cardId } = f.shows()[0].message;
  assert.deepStrictEqual(await f.visible(cardId), { type: 'ok' });
  const get = chrome.storage.local.get;
  let finish;
  chrome.storage.local.get = (keys, cb) => {
    if (Array.isArray(keys) && keys.length === 1 && keys[0] === 'pairingSecret') {
      finish = () => get(keys, cb);
    } else get(keys, cb);
  };
  const saving = f.invoke({ type: 'socialSaveCardAction', cardId, action: 'save' });
  await new Promise(setImmediate);
  assert.equal(typeof finish, 'function');
  chrome.webNavigation.onHistoryStateUpdated.fire({ tabId: f.tab.id, frameId: 0 });
  finish();
  assert.deepStrictEqual(await saving, { type: 'socialSaveCardUnavailable' });
  assert.equal(f.native.filter(({ type }) => type === 'recordSocialSignIn').length, 0);
});
