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

test("capture refuses subframes, HTTP, mismatched URLs, implausible numbers, invalid metadata, never sites and disabled settings", async () => {
  const refusals = [
    () => capture(page(checkoutUrl, { frameId: 1 })),
    () => capture(page("http://shop.example/checkout")),
    () => capture(checkout, { url: landingUrl }),
    () => capture(checkout, { number: "4242424242424241" }),
    () => capture(checkout, { holder: "Alice\nBob" }),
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
  await capture();
  nativeReply = (_message, reply) => reply({ type: "locked" });
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.ok(pending());
  nativeReply = (_message, reply) => reply({ type: "unlocked" });
  await request({ type: "getUnlockOptions" }, popup);
  nativeReply = (_message, reply) => reply(status);
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
});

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

test("a stale cardStatus cannot show after a lock that retains the pending card", async () => {
  await capture();
  let finish;
  nativeReply = (_message, reply) => { finish = reply; };
  const result = landing();
  await flush();
  nativeReply = (_message, reply) => reply({ type: "locked" });
  await request({ type: "getUnlockOptions" }, popup);
  assert.ok(pending());
  finish(status);
  assert.deepEqual(await result, { type: "cardSaveUnavailable" });
  assert.equal(shows().length, 0);
  assert.ok(pending());
  nativeReply = (_message, reply) => reply(status);
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
});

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

function watcherFixture({ html, enabled = () => true, isUserSubmit = (e) => e.user, wasFilled = () => false } = {}) {
  const document = parseHtml(html || `<form><input id="number" autocomplete="cc-number" value="${number}">
    <input autocomplete="cc-name" value="Alice"><input autocomplete="cc-exp" value="8/2029">
    <input id="cvc" autocomplete="cc-csc" value="123"><button id="pay">Pay now</button></form>`);
  document.location = new URL(checkoutUrl);
  const sent = [];
  let now = 100;
  const watcher = createCardSubmitWatcher({ document, enabled, isUserSubmit, wasFilled, now: () => now,
    send: (msg) => sent.push(msg) });
  return { document, watcher, sent, advance: (ms) => { now += ms; },
    submit: (user = true) => watcher.onSubmit({ target: document.querySelector("form"), isTrusted: true, user }),
    click: (isTrusted = true) => watcher.onClick({ target: document.getElementById("pay"), isTrusted }),
  };
}

test("trusted Pay and submit deduplicate; script submits and untrusted clicks send nothing", () => {
  assert.equal(FRAME_FEATURE_POLICY.cardCapture, "topOnly");
  const f = watcherFixture();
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

test("disabled capture and controls that lost their live role are never read", () => {
  let enabled = false;
  const f = watcherFixture({ enabled: () => enabled });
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

test("an unchanged MyPass fill is skipped, including when a page formats the digits", () => {
  const f = watcherFixture({ wasFilled: (node, digits) => node.id === "number" && digits === number });
  const node = f.document.getElementById("number");
  node.value = "4242 4242-4242 4242";
  f.submit();
  assert.deepEqual(f.sent, []);
  node.value = newNumber;
  f.submit();
  assert.equal(f.sent[0].number, newNumber);
});

test("JavaScript pay controls work in a formless checkout and native form member names cannot shadow capture", () => {
  const loose = watcherFixture({ html: `<div><input autocomplete="cc-number" value="${number}">
    <div role="button"><span id="pay">Pay now</span></div></div>` });
  loose.click();
  assert.equal(loose.sent[0].number, number);
  const native = watcherFixture();
  const form = native.document.querySelector("form");
  Object.defineProperties(form, { elements: { value: null }, contains: { value: null } });
  native.click();
  assert.equal(native.sent[0].number, number);
});
