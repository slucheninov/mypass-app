const assert = require("node:assert/strict");
const { beforeEach, afterEach, test } = require("node:test");
const { parseHtml } = require("./miniDom.js");
const { createCardSubmitWatcher, FRAME_FEATURE_POLICY } = require("../content.js");

const checkoutUrl = "https://shop.example/checkout";
const landingUrl = "https://shop.example/thanks";
const number = "4242424242424242";
const newNumber = "5555555555554444";
const pendingKey = "paymentCardPending";
const neverKey = "paymentCardNeverSites";
const alarmName = "mypass-payment-card-expiry";
const settingsKey = require("../shared/autofill-settings.js").AUTOFILL_SETTINGS_KEY;
const status = { type: "cardStatus", sameSite: true, exists: false, site: "shop.example", brand: "Visa", vaultBinding: "binding" };
const event = () => ({
  addListener(listener) { this.emit = listener; },
});
const events = {
  onRemoved: event(), onReplaced: event(), onChanged: event(), onAlarm: event(), onHistoryStateUpdated: event(),
};
const extensionUrl = (file) => `chrome-extension://test/${file}`;
global.chrome = {
  runtime: { id: "test", getURL: extensionUrl, onMessage: event() },
  tabs: { onRemoved: events.onRemoved, onReplaced: events.onReplaced },
  storage: { onChanged: events.onChanged },
  alarms: { onAlarm: events.onAlarm },
  webNavigation: { onHistoryStateUpdated: events.onHistoryStateUpdated },
};

const background = require("../background.js");
const page = (url, extra = {}) => ({
  id: "test", url, origin: new URL(url).origin, frameId: 0, documentId: "checkout",
  documentLifecycle: "active", tab: { id: 7, windowId: 1 }, ...extra,
});
const checkout = page(checkoutUrl);
const landed = page(landingUrl, { documentId: "landing" });
const popup = { id: "test", url: extensionUrl("popup.html") };
const request = (message, sender) => new Promise((resolve) => {
  if (!background.handleRuntimeMessage(message, sender, resolve)) resolve("unhandled");
});
const capture = (sender = checkout, extra = {}) =>
  request({ type: "cardCapture", url: sender.url, number, holder: "Alice", expiry: "08/29", cvc: "123", ...extra }, sender);
const landing = (sender = landed) => request({ type: "cardSaveRequest", url: sender.url }, sender);

let local, session, alarms, calls, delivered, frames, acknowledge, nativeReply;
const pending = (tabId = 7) => session[pendingKey]?.[tabId];
const shows = () => delivered.filter(({ message }) => message.type === "cardSaveShow");
const area = (store) => ({
  get(keys, cb) {
    cb(structuredClone(Object.fromEntries([].concat(keys).filter((key) => key in store).map((key) => [key, store[key]]))));
  },
  set(data, cb) { Object.assign(store, structuredClone(data)); cb?.(); },
  remove(key, cb) { delete store[key]; cb?.(); },
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  local = { pairingSecret: "proof" };
  session = {};
  alarms = new Map();
  calls = [];
  delivered = [];
  frames = new Map([[7, landed]]);
  acknowledge = true;
  nativeReply = (_message, reply) => reply(status);
  chrome.storage.local = area(local);
  chrome.storage.session = area(session);
  chrome.alarms.create = async (name, args) => alarms.set(name, args);
  chrome.alarms.clear = async (name) => alarms.delete(name);
  chrome.webNavigation.getFrame = async ({ tabId }) => frames.get(tabId);
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    delivered.push({ tabId, message, target });
    if (message.type === "cardSaveShow" && acknowledge) return { type: "cardSaveMounted", cardId: message.cardId };
    if (message.type === "autofillOfferShow") return { type: "autofillOfferMounted", sheetId: message.sheetId };
  };
  chrome.runtime.sendNativeMessage = (_host, message, reply) => {
    calls.push(message);
    nativeReply(message, reply);
  };
  background.resetSocialSignInStateForTests();
  background.resetPaymentCardStateForTests?.();
});
afterEach(() => {
  background.resetPaymentCardStateForTests?.();
  background.resetSocialSignInStateForTests();
});

test("capture is scoped to the tab and stored only in session without CVC", async () => {
  assert.deepEqual(await capture(), { type: "ok" });
  assert.equal(pending().number, number);
  assert.equal(pending().holder, "Alice");
  assert.equal(pending().expiry, "08/29");
  assert.equal(pending().checkoutUrl, checkoutUrl);
  assert.equal(pending().documentId, "checkout");
  assert.ok(!("cvv" in pending()) && !("cvc" in pending()));
  assert.ok(!JSON.stringify(local).includes(number));
  assert.deepEqual(alarms.get(alarmName), { when: pending().capturedAt + 600000 });
  await capture(checkout, { number: newNumber });
  assert.equal(pending().number, newNumber);
});

for (const [label, holder, expected] of [
  ["whitespace and invisible characters", " Alice\t\u200b \u00adEx\u0007ample ", "Alice Example"],
  ["256 Unicode scalar values", "\u{1F9D1}".repeat(256), "\u{1F9D1}".repeat(256)],
  ["an overlong name", "x".repeat(257), ""],
  ["an unpaired surrogate", "Alice\uD800", ""],
]) {
  test(`capture keeps the card and normalizes its holder with ${label}`, async () => {
    assert.deepEqual(await capture(checkout, { holder }), { type: "ok" });
    assert.equal(pending().number, number);
    assert.equal(pending().holder, expected);
  });
}

test("capture refuses subframes, HTTP, mismatched URLs, implausible numbers, invalid metadata, never sites and disabled settings", async () => {
  const refusals = [
    () => capture(page(checkoutUrl, { frameId: 1 })),
    () => capture(page("http://shop.example/checkout")),
    () => capture(checkout, { url: landingUrl }),
    () => capture(checkout, { number: "4242424242424241" }),
    () => capture(checkout, { expiry: "13/29" }),
    () => capture(checkout, { expiry: "08/29\n" }),
    () => { local[neverKey] = ["example"]; return capture(); },
    () => { delete local[neverKey]; local[settingsKey] = { showCards: false }; return capture(); },
  ];
  for (const refuse of refusals) assert.deepEqual(await refuse(), { type: "cardCaptureRefused" });
  assert.equal(pending(), undefined);
});

test("reloads, query/hash changes, other tabs and a 3-D Secure detour do not ask native", async () => {
  await capture();
  for (const sender of [
    page(checkoutUrl, { documentId: "reload" }), page(checkoutUrl + "?error=declined"),
    page(checkoutUrl + "#done"), page("https://bank.example/3ds"),
    page(landingUrl, { tab: { id: 8, windowId: 1 } }),
  ]) assert.deepEqual(await landing(sender), { type: "cardSaveUnavailable" });
  assert.deepEqual(calls, []);
  assert.ok(pending());
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  assert.deepEqual(calls, [{ type: "cardExists", number, checkoutUrl, url: landingUrl, pairing: "proof" }]);
});

test("a same-document checkout path change shows masked details and consumes the capture once the card is seen", async () => {
  await capture();
  const spa = page(landingUrl);
  frames.set(7, spa);
  assert.deepEqual(await landing(spa), { type: "cardSaveMounted" });
  const [{ message, target, tabId }] = shows();
  assert.equal(tabId, 7);
  assert.deepEqual(target, { frameId: 0, documentId: spa.documentId });
  assert.deepEqual(Object.keys(message).sort(), [
    "brand", "captureDeadlineMs", "cardId", "deadlineMs", "expiry", "last4", "origin", "pageUrl", "type",
  ]);
  assert.equal(message.last4, "4242");
  assert.equal(message.expiry, "08/29");
  assert.ok(!JSON.stringify(message).includes(number));
  // The mount alone keeps the capture: a page that drops the card before it is seen can ask again.
  assert.ok(pending());
  assert.deepEqual(await request({ type: "cardSaveVisible", cardId: message.cardId }, spa), { type: "ok" });
  assert.equal(pending(), undefined);
  assert.equal(alarms.has(alarmName), false);
  assert.deepEqual(await landing(spa), { type: "cardSaveUnavailable" });
  assert.equal(shows().length, 1);
});

test("a missing acknowledgment leaves the pending card available", async () => {
  await capture();
  acknowledge = false;
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.ok(pending());
  acknowledge = true;
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
});

test("duplicates and never sites consume a capture; native site mismatch and missing binding preserve it", async () => {
  for (const [response, kept] of [
    [{ ...status, exists: true }, false],
    [{ ...status, sameSite: false }, true],
    [{ ...status, vaultBinding: undefined }, true],
    [{ ...status, site: "example" }, false],
  ]) {
    await capture();
    nativeReply = (_message, reply) => {
      if (response.site === "example") local[neverKey] = ["example"];
      reply(response);
    };
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
    assert.equal(Boolean(pending()), kept);
  }
  assert.equal(shows().length, 0);
});

test("a capture made while locked survives for a later unlocked request", async () => {
  nativeReply = (_message, reply) => reply({ type: "locked" });
  await request({ type: "getUnlockOptions" }, popup);
  await capture();
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.ok(pending());
  nativeReply = (_message, reply) => reply({ type: "unlocked" });
  await request({ type: "getUnlockOptions" }, popup);
  nativeReply = (_message, reply) => reply(status);
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
});

const fillId = "card-v1:binding:0123456789abcdef0123456789abcdef";
for (const [type, response] of [
  ["getCardSuggestions", { type: "cardList", cards: [] }],
  ["fillCard", { type: "card", card: { id: fillId, number } }],
]) {
  test(`a successful ${type} lets a later lock clear the capture at landing`, async () => {
    nativeReply = (_message, reply) => reply(response);
    assert.equal((await request({ type, id: fillId, url: checkoutUrl }, checkout)).type, response.type);
    await capture();
    nativeReply = (_message, reply) => reply({ type: "locked" });
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
    assert.equal(pending(), undefined);
  });
}

test("a delayed card list does not overwrite a newer locked observation", async () => {
  let finish;
  nativeReply = (_message, reply) => { finish = reply; };
  const menu = request({ type: "getCardSuggestions", url: checkoutUrl }, checkout);
  await flush();
  nativeReply = (_message, reply) => reply({ type: "locked" });
  await request({ type: "getUnlockOptions" }, popup);
  finish({ type: "cardList", cards: [] });
  await menu;
  await capture();
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.ok(pending());
});

for (const [type, reply] of [
  ["getCardSuggestions", { type: "cardList", cards: [{ id: fillId, brand: "Visa", last4: "4242", holder: "Alice" }] }],
  ["fillCard", { type: "card", card: { id: fillId, number, holder: "Alice", cvv: "123" } }],
]) {
  for (const [what, invalidate] of [
    ["a newer lock observation", async () => {
      nativeReply = (_message, answer) => answer({ type: "locked" });
      await request({ type: "getUnlockOptions" }, popup);
    }],
    ["a pairing change", async () => events.onChanged.emit({ pairingSecret: { oldValue: "proof", newValue: "new" } }, "local")],
    ["a native pairing refusal when local key removal fails", async () => {
      chrome.storage.local.remove = (key, callback) => {
        assert.equal(key, "pairingSecret");
        chrome.runtime.lastError = { message: "Injected key removal failure" };
        callback();
        delete chrome.runtime.lastError;
      };
      nativeReply = (_message, answer) => answer({ type: "pairingRequired" });
      await request({ type: "getUnlockOptions" }, popup);
      assert.equal(local.pairingSecret, "proof");
    }],
    ["turning cards off", async () => events.onChanged.emit({ [settingsKey]: { newValue: { showCards: false } } }, "local")],
  ]) {
    test(`a delayed ${type} reply delivers no card data after ${what}`, async () => {
      let finish;
      nativeReply = (_message, answer) => { finish = answer; };
      const pendingReply = request({ type, id: fillId, url: checkoutUrl }, checkout);
      await flush();
      assert.ok(finish, "the native request is in flight");
      await invalidate();
      finish(structuredClone(reply));
      const delivered = await pendingReply;
      assert.ok(!("card" in delivered) && !("cards" in delivered), JSON.stringify(delivered));
      assert.ok(!JSON.stringify(delivered).includes(number) && !JSON.stringify(delivered).includes("Alice"));
    });
  }
}

test("an observed unlocked-to-locked transition clears the pending card and dismisses mounted sheets", async () => {
  await capture();
  nativeReply = (_message, reply) => reply({ type: "unlocked" });
  await request({ type: "getUnlockOptions" }, popup);
  nativeReply = (_message, reply) => reply(status);
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  await capture();
  nativeReply = (_message, reply) => reply({ type: "locked" });
  await request({ type: "getUnlockOptions" }, popup);
  assert.equal(pending(), undefined);
  assert.equal(alarms.has(alarmName), false);
  assert.equal(delivered.find(({ message }) => message.type === "cardSaveDismiss")?.message.reason, "locked");
});

test("a worker that wakes while locked notifies existing top-frame card pickers", async () => {
  chrome.tabs.query = async () => [{ id: 7 }, { id: 9 }];
  try {
    nativeReply = (_message, reply) => reply({ type: "locked" });
    await request({ type: "getUnlockOptions" }, popup);
    await request({ type: "getUnlockOptions" }, popup);
    await flush();
    const notices = delivered.filter(({ message }) => message.type === "cardPickerLocked");
    assert.deepEqual(notices.map(({ tabId, target }) => ({ tabId, target })), [7, 9].map((tabId) => ({ tabId, target: { frameId: 0 } })));
    assert.ok(notices.every(({ message }) => Number.isFinite(message.lockedAt)));
  } finally {
    delete chrome.tabs.query;
  }
});

test("a failed tab enumeration keeps the picker notice pending for the next locked reply", async () => {
  let fail = true;
  chrome.tabs.query = async () => {
    if (fail) throw new Error("Injected tab query failure");
    return [{ id: 7 }];
  };
  const notices = () => delivered.filter(({ message }) => message.type === "cardPickerLocked");
  try {
    nativeReply = (_message, reply) => reply({ type: "locked" });
    await request({ type: "getUnlockOptions" }, popup);
    await flush();
    assert.equal(notices().length, 0);
    fail = false;
    await request({ type: "getUnlockOptions" }, popup);
    await flush();
    assert.equal(notices().length, 1);
    await request({ type: "getUnlockOptions" }, popup);
    await flush();
    assert.equal(notices().length, 1, "a delivered notice is not repeated while locked");
  } finally {
    delete chrome.tabs.query;
  }
});

test("an unlock while tabs are enumerated still delivers the notice with its lock time", async () => {
  let finish;
  chrome.tabs.query = () => new Promise((resolve) => { finish = resolve; });
  try {
    const before = Date.now();
    nativeReply = (_message, reply) => reply({ type: "locked" });
    await request({ type: "getUnlockOptions" }, popup);
    nativeReply = (_message, reply) => reply({ type: "unlocked" });
    await request({ type: "getUnlockOptions" }, popup);
    finish([{ id: 7 }]);
    await flush();
    const [notice] = delivered.filter(({ message }) => message.type === "cardPickerLocked");
    assert.ok(notice, "the notice for the observed lock is delivered");
    assert.ok(notice.message.lockedAt >= before && notice.message.lockedAt <= Date.now());
  } finally {
    delete chrome.tabs.query;
  }
});

test("closing or replacing a tab, changing pairing and turning cards off clear pending captures", async () => {
  for (const drop of [
    () => events.onRemoved.emit(7),
    () => events.onReplaced.emit(8, 7),
    () => events.onChanged.emit({ pairingSecret: { oldValue: "proof", newValue: "new" } }, "local"),
    () => events.onChanged.emit({ [settingsKey]: { newValue: { showCards: false } } }, "local"),
  ]) {
    await capture();
    drop();
    await flush();
    assert.equal(pending(), undefined);
  }
});

test("the pending window is exclusive at 600000 ms and the alarm tracks the earliest capture", async (t) => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  await capture();
  now += 50;
  await capture(page(checkoutUrl, { tab: { id: 8, windowId: 1 } }));
  assert.equal(alarms.get(alarmName).when, now - 50 + 600000);
  now += 599949;
  await background.sweepPaymentCards();
  assert.ok(pending());
  now += 1;
  events.onAlarm.emit({ name: alarmName });
  await flush();
  assert.equal(pending(), undefined);
  assert.ok(pending(8));
  assert.equal(alarms.get(alarmName).when, now + 1000);
  now += 1000;
  await background.sweepPaymentCards();
  assert.equal(pending(8), undefined);
  assert.equal(alarms.has(alarmName), false);
});

test("the store keeps the 20 newest tabs and survives a worker restart", async (t) => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now++);
  for (let id = 1; id <= 21; id++) await capture(page(checkoutUrl, { tab: { id, windowId: 1 } }));
  assert.equal(Object.keys(session[pendingKey]).length, 20);
  assert.equal(pending(1), undefined);
  background.resetPaymentCardStateForTests();
  assert.ok(pending());
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
});

test("a lock observed after a worker restart still clears a capture taken while unlocked", async () => {
  nativeReply = (_message, reply) => reply({ type: "unlocked" });
  await request({ type: "getUnlockOptions" }, popup);
  await capture();
  assert.equal(session.paymentCardLockState, "unlocked");
  assert.ok(!("paymentCardLockState" in local));
  background.resetPaymentCardStateForTests();
  nativeReply = (_message, reply) => reply({ type: "locked" });
  await request({ type: "getUnlockOptions" }, popup);
  assert.equal(pending(), undefined);
  assert.equal(session.paymentCardLockState, "locked");
  nativeReply = (_message, reply) => reply({ type: "unlocked" });
  await request({ type: "getUnlockOptions" }, popup);
  nativeReply = (_message, reply) => reply(status);
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.equal(shows().length, 0);

  // A capture taken after a locked observation survives a restart and a repeated lock reply.
  await capture();
  nativeReply = (_message, reply) => reply({ type: "locked" });
  await request({ type: "getUnlockOptions" }, popup);
  await capture();
  background.resetPaymentCardStateForTests();
  await request({ type: "getUnlockOptions" }, popup);
  assert.ok(pending());
});

for (const recovery of ["another lock", "an unlock", "a worker restart before unlock"]) {
  test(`a failed lock-time capture removal is retried on ${recovery}`, async () => {
    nativeReply = (_message, reply) => reply({ type: "unlocked" });
    await request({ type: "getUnlockOptions" }, popup);
    await capture();
    const remove = chrome.storage.session.remove;
    chrome.storage.session.remove = (key, callback) => {
      assert.equal(key, pendingKey);
      chrome.runtime.lastError = { message: "Injected capture removal failure" };
      callback();
      delete chrome.runtime.lastError;
    };
    nativeReply = (_message, reply) => reply({ type: "locked" });
    await request({ type: "getUnlockOptions" }, popup);
    assert.ok(pending(), "the failed removal left the capture in session storage");
    chrome.storage.session.remove = remove;
    if (recovery === "a worker restart before unlock") background.resetPaymentCardStateForTests();
    if (recovery === "another lock") await request({ type: "getUnlockOptions" }, popup);
    nativeReply = (_message, reply) => reply({ type: "unlocked" });
    await request({ type: "getUnlockOptions" }, popup);
    background.resetPaymentCardStateForTests();
    nativeReply = (_message, reply) => reply(status);
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
    assert.equal(pending(), undefined);
    assert.equal(shows().length, 0);
  });
}

for (const restore of ["an unlock", "a landing"]) {
  test(`a lock observed while session storage is unreadable after a restart still clears the capture before ${restore}`, async () => {
    nativeReply = (_message, reply) => reply({ type: "unlocked" });
    await request({ type: "getUnlockOptions" }, popup);
    await capture();
    assert.equal(session.paymentCardLockState, "unlocked");
    background.resetPaymentCardStateForTests();
    const get = chrome.storage.session.get;
    chrome.storage.session.get = (keys, callback) => {
      chrome.runtime.lastError = { message: "Injected session read failure" };
      callback(undefined);
      delete chrome.runtime.lastError;
    };
    // The startup sweep and the first locked reply both fail to read the store.
    await assert.rejects(background.sweepPaymentCards());
    nativeReply = (_message, reply) => reply({ type: "locked" });
    await request({ type: "getUnlockOptions" }, popup);
    assert.deepEqual(await capture(), { type: "cardCaptureRefused" }, "an unreadable store accepts no capture");
    assert.ok(pending(), "the unreadable store still holds the capture");
    chrome.storage.session.get = get;
    if (restore === "an unlock") {
      nativeReply = (_message, reply) => reply({ type: "unlocked" });
      await request({ type: "getUnlockOptions" }, popup);
      assert.equal(pending(), undefined);
    }
    nativeReply = (_message, reply) => reply(status);
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
    assert.equal(pending(), undefined);
    assert.equal(shows().length, 0);
  });
}

test("a recovered passkey sheet defers a landing before native lookup", async () => {
  await capture();
  session[background.PENDING_KEY] = { requestId: "passkey", sheet: { tabId: 7 } };
  assert.deepEqual(await landing(), { type: "cardSaveWaiting" });
  assert.deepEqual(calls, []);
});

test("an autofill offer defers a landing and sends a retry when revoked", async () => {
  await capture();
  const offer = request({ type: "autofillOfferRequest" }, landed);
  assert.deepEqual(await landing(), { type: "cardSaveWaiting" });
  await offer;
  await flush();
  const retry = delivered.find(({ message }) => message.type === "cardSaveRetry");
  assert.deepEqual(retry, {
    tabId: 7, target: { frameId: 0, documentId: "landing" },
    message: { type: "cardSaveRetry", pageUrl: landingUrl, origin: landed.origin },
  });
});

test("a lookup cannot mount after the capture is superseded or its landing document changes", async () => {
  for (const change of [
    () => capture(checkout, { number: newNumber }),
    () => { frames.set(7, page(landingUrl, { documentId: "new-doc" })); },
  ]) {
    await capture();
    let finish;
    nativeReply = (_message, reply) => { finish = reply; };
    const result = landing();
    await flush();
    await change();
    finish(status);
    assert.deepEqual(await result, { type: "cardSaveUnavailable" });
    assert.equal(shows().length, 0);
    assert.ok(pending());
  }
});

test("a lock while checking the landing document prevents an in-flight show", async () => {
  await capture();
  let finishFrame;
  chrome.webNavigation.getFrame = () => new Promise((resolve) => { finishFrame = resolve; });
  const result = landing();
  await flush();
  assert.equal(typeof finishFrame, "function");
  nativeReply = (_message, reply) => reply({ type: "locked" });
  const lock = request({ type: "getUnlockOptions" }, popup);
  await flush();
  finishFrame(landed);
  await lock;
  assert.deepEqual(await result, { type: "cardSaveUnavailable" });
  assert.equal(shows().length, 0);
  assert.equal(pending(), undefined);
});

for (const exists of [false, true]) {
  test(`a stale cardStatus (exists=${exists}) cannot show or consume a capture retained by lock`, async () => {
    await capture();
    let finish;
    nativeReply = (_message, reply) => { finish = reply; };
    const result = landing();
    await flush();
    nativeReply = (_message, reply) => reply({ type: "locked" });
    await request({ type: "getUnlockOptions" }, popup);
    assert.ok(pending());
    finish({ ...status, exists });
    assert.deepEqual(await result, { type: "cardSaveUnavailable" });
    assert.equal(shows().length, 0);
    assert.ok(pending());
    nativeReply = (_message, reply) => reply(status);
    assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  });
}

test("an expired capture cannot show even when the native existence check started before the deadline", async (t) => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  await capture();
  let finish;
  nativeReply = (_message, reply) => { finish = reply; };
  const result = landing();
  await flush();
  now += 600000;
  finish(status);
  assert.deepEqual(await result, { type: "cardSaveUnavailable" });
  assert.equal(shows().length, 0);
  assert.equal(pending(), undefined);
});

function watcherFixture(t, { html, enabled = () => true, isUserSubmit = (e) => e.user, wasFilled = () => false } = {}) {
  const document = parseHtml(html || `<form><input id="number" autocomplete="cc-number" value="${number}">
    <input autocomplete="cc-name" value="Alice"><input autocomplete="cc-exp" value="8/2029">
    <input id="cvc" autocomplete="cc-csc" value="123"><button id="pay">Pay now</button></form>`);
  document.location = new URL(checkoutUrl);
  const sent = [];
  const watcher = createCardSubmitWatcher({ document, enabled, isUserSubmit, wasFilled,
    send: (msg) => sent.push(msg) });
  return { document, watcher, sent, advance: (ms) => t.mock.timers.tick(ms),
    submit: (user = true) => watcher.onSubmit({ target: document.querySelector("form"), isTrusted: true, user }),
    click: (isTrusted = true) => watcher.onClick({ target: document.getElementById("pay"), isTrusted }),
  };
}

test("trusted Pay and submit deduplicate; script submits and untrusted clicks send nothing", (t) => {
  assert.equal(FRAME_FEATURE_POLICY.cardCapture, "topOnly");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const f = watcherFixture(t);
  Object.defineProperty(f.document.getElementById("cvc"), "value", { get() { assert.fail("CVC read"); } });
  f.click(false);
  f.submit(false);
  assert.deepEqual(f.sent, []);
  f.click();
  f.advance(1999);
  f.submit();
  assert.deepEqual(f.sent, [{ type: "cardCapture", url: checkoutUrl, number, holder: "Alice", expiry: "08/29" }]);
  f.advance(1);
  f.submit();
  assert.equal(f.sent.length, 2);
});

test("disabled capture and controls that lost their live role are never read", (t) => {
  let enabled = false;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const f = watcherFixture(t, { enabled: () => enabled });
  const node = f.document.getElementById("number");
  Object.defineProperty(node, "value", { get() { assert.fail("number read"); } });
  f.submit();
  f.click();
  enabled = true;
  node.setAttribute("autocomplete", "username");
  f.submit();
  f.click();
  assert.deepEqual(f.sent, []);
});

test("an unchanged MyPass fill is skipped, including when a page formats the digits", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const f = watcherFixture(t, { wasFilled: (node, digits) => node.id === "number" && digits === number });
  const node = f.document.getElementById("number");
  node.value = "4242 4242-4242 4242";
  f.submit();
  assert.deepEqual(f.sent, []);
  node.value = newNumber;
  f.submit();
  assert.equal(f.sent[0].number, newNumber);
});

test("JavaScript pay controls work in a formless checkout and native form member names cannot shadow capture", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const loose = watcherFixture(t, { html: `<div><input autocomplete="cc-number" value="${number}">
    <div role="button"><span id="pay">Pay now</span></div></div>` });
  loose.click();
  assert.equal(loose.sent[0].number, number);
  const native = watcherFixture(t);
  const form = native.document.querySelector("form");
  Object.defineProperties(form, { elements: { value: null }, contains: { value: null } });
  native.click();
  assert.equal(native.sent[0].number, number);
});
