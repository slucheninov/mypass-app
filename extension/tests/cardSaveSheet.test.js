// The save card offered after a checkout: the closed-shadow sheet (shared/card-save-sheet.js), the
// page controller that asks the worker on landing (content.js createCardSavePage) and the worker's
// Save, Not now and Never actions (background.js actOnCardSave).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { beforeEach, afterEach, mock, test } = require("node:test");
const { t } = require("../shared/i18n.js");
const { harness: sheetHarness, click, key } = require("./pageSheetHarness.js");

const checkoutUrl = "https://shop.example/checkout";
const landingUrl = "https://shop.example/thanks";
const number = "4242424242424242";
const pendingKey = "paymentCardPending";
const neverKey = "paymentCardNeverSites";
const status = { type: "cardStatus", sameSite: true, exists: false, site: "shop.example", brand: "Visa", vaultBinding: "b" };
const listenerEvent = () => ({ addListener(listener) { this.emit = listener; } });
const events = {
  onRemoved: listenerEvent(), onReplaced: listenerEvent(), onChanged: listenerEvent(), onAlarm: listenerEvent(),
  onHistoryStateUpdated: listenerEvent(), onReferenceFragmentUpdated: listenerEvent(), onCommitted: listenerEvent(),
};
const extensionUrl = (file) => `chrome-extension://test/${file}`;
global.chrome = {
  runtime: { id: "test", getURL: extensionUrl, onMessage: listenerEvent() },
  tabs: { onRemoved: events.onRemoved, onReplaced: events.onReplaced },
  storage: { onChanged: events.onChanged },
  alarms: { onAlarm: events.onAlarm },
  webNavigation: {
    onHistoryStateUpdated: events.onHistoryStateUpdated,
    onReferenceFragmentUpdated: events.onReferenceFragmentUpdated,
    onCommitted: events.onCommitted,
  },
};

const background = require("../background.js");
const { createCardSavePage, createCardSettingsGate } = require("../content.js");
const { normalizeAutofillSettings } = require("../shared/autofill-settings.js");
const createCardSaveSheet = (env) => require("../shared/card-save-sheet.js").createController(env);

// --- The sheet ---

const model = { cardId: "card-1", brand: "Visa", last4: "4242", expiry: "08/29", deadlineMs: 60_000 };
const visible = { type: "cardSaveVisible", cardId: model.cardId };
const action = (name) => ({ type: "cardSaveAction", cardId: model.cardId, action: name });
const settle = () => new Promise(setImmediate);

function sheet(options = {}) {
  return sheetHarness((env) => createCardSaveSheet(env), options);
}

function summary(h) {
  return h.shadow.querySelector("bdi").getAttribute("data-label");
}

test("the card shows brand, last four and expiry and never more", () => {
  const h = sheet();
  assert.equal(h.controller.show(model), true);
  assert.equal(h.host.shadowRoot, null);
  assert.equal(h.shadow.querySelector("header .mypass-brand").textContent, t("extName"));
  assert.equal(h.shadow.querySelector("h2").textContent, t("cardSaveTitle"));
  assert.equal(summary(h), "Visa •••• 4242 · 08/29");
  // The summary is CSS generated content: find-in-page cannot match it.
  assert.ok(!h.shadow.textContent.includes("4242"));
  assert.equal(h.button(t("dismiss"), true).getAttribute("aria-label"), t("dismiss"));
  assert.ok(h.button("save"));
  assert.ok(h.button("cardSaveNotNow"));
  assert.ok(h.button("neverForThisSite"));
  assert.equal(h.shadow.querySelector('[role="status"]').textContent, "");

  const generic = sheet();
  assert.equal(generic.controller.show({ ...model, brand: null, expiry: "" }), true);
  assert.equal(summary(generic), `${t("cardGeneric")} •••• 4242`);
  assert.equal(summary(generic), "Card •••• 4242");
  for (const rendered of [h, generic]) {
    assert.ok(!/\d{5,}/.test(rendered.shadow.textContent + summary(rendered)));
  }
});

test("a model with more than the masked summary is refused", () => {
  for (const bad of [
    { ...model, last4: "424242" }, { ...model, last4: number }, { ...model, expiry: "08/2029 4242" },
    { ...model, brand: number + number + number }, { ...model, cardId: "" }, { ...model, deadlineMs: 0 },
  ]) {
    const h = sheet();
    assert.equal(h.controller.show(bad), false);
    assert.equal(h.host, undefined);
  }
});

test("save and never need 500 ms of stable visibility and the visible receipt", async () => {
  const h = sheet();
  h.controller.show(model);
  h.elapsed(499);
  click(h.button("save"));
  assert.deepEqual(h.sent, [visible]);
  await Promise.resolve();
  click(h.button("save"), false);
  assert.deepEqual(h.sent, [visible]);
  h.elapsed(1);
  click(h.button("save"));
  assert.deepEqual(h.sent, [visible, action("save")]);

  const never = sheet();
  never.controller.show(model);
  never.elapsed(499);
  await Promise.resolve();
  click(never.button("neverForThisSite"));
  assert.deepEqual(never.sent, [visible]);
  never.elapsed(1);
  click(never.button("neverForThisSite"));
  assert.deepEqual(never.sent, [visible, action("never")]);

  const notNow = sheet();
  notNow.controller.show(model);
  click(notNow.button("cardSaveNotNow"));
  assert.deepEqual(notNow.sent, [action("notNow")]);
  assert.equal(notNow.host.isConnected, false);
});

test("a refused visible receipt closes the card and keeps save blocked", async () => {
  const h = sheet({ send: (msg) => Promise.resolve(msg.type === "cardSaveVisible" ? { type: "cardSaveUnavailable" } : { type: "ok" }) });
  h.controller.show(model);
  h.elapsed(0);
  await settle();
  assert.deepEqual(h.sent, [visible]);
  assert.equal(h.host.isConnected, false);
  assert.equal(h.controller.isOpen(), false);
});

test("save outcomes announce saved, already saved or locked then close", async () => {
  for (const [reply, label] of [
    [{ type: "ok", outcome: "saved" }, "cardSaveSaved"],
    [{ type: "ok", outcome: "alreadySaved" }, "cardSaveAlreadySaved"],
    [{ type: "locked" }, "myPassLocked"],
  ]) {
    const h = sheet({ send: (msg) => Promise.resolve(msg.type === "cardSaveVisible" ? { type: "ok" } : reply) });
    h.controller.show(model);
    h.elapsed(500);
    await settle();
    click(h.button("save"));
    assert.equal(h.shadow.querySelectorAll("button").length, 0);
    await settle();
    assert.equal(h.shadow.querySelector('[role="status"]').textContent, t(label));
    h.elapsed(999, { runFrames: false });
    assert.equal(h.host.isConnected, true);
    h.elapsed(1, { runFrames: false });
    assert.equal(h.host.isConnected, false);
    assert.equal(h.controller.isOpen(), false);
  }
  const failed = sheet({ send: (msg) => Promise.resolve(msg.type === "cardSaveVisible" ? { type: "ok" } : { type: "error" }) });
  failed.controller.show(model);
  failed.elapsed(500);
  await settle();
  click(failed.button("save"));
  await settle();
  assert.equal(failed.host.isConnected, false);
});

test("close, escape and expiry send close; the unseen timeout sends unavailable and a preemption preempted", () => {
  const closed = sheet();
  closed.controller.show(model);
  click(closed.button(t("dismiss"), true));
  assert.deepEqual(closed.sent, [action("close")]);
  assert.equal(closed.host.isConnected, false);

  const escaped = sheet();
  escaped.controller.show(model);
  key(escaped.prior, "Escape");
  assert.deepEqual(escaped.sent, [action("close")]);

  const expired = sheet();
  expired.controller.show(model);
  expired.elapsed(0);
  expired.elapsed(60_000, { runFrames: false });
  assert.deepEqual(expired.sent, [visible, action("close")]);

  const unseen = sheet({ visibility: false });
  unseen.controller.show(model);
  unseen.elapsed(1_500);
  assert.deepEqual(unseen.sent, [action("unavailable")]);

  const preempted = sheet();
  preempted.controller.show(model);
  preempted.controller.close();
  assert.deepEqual(preempted.sent, [action("preempted")]);
  assert.equal(preempted.host.isConnected, false);
  assert.equal(preempted.controller.isOpen(), false);
});

test("a worker dismissal closes silently, or announces a lock", () => {
  const h = sheet();
  h.controller.show(model);
  h.controller.dismiss({ cardId: "other" });
  assert.equal(h.host.isConnected, true);
  h.controller.dismiss({ cardId: model.cardId });
  assert.equal(h.host.isConnected, false);
  assert.deepEqual(h.sent, []);

  const locked = sheet();
  locked.controller.show(model);
  locked.controller.dismiss({ cardId: model.cardId, reason: "locked" });
  assert.equal(locked.shadow.querySelector('[role="status"]').textContent, t("myPassLocked"));
  assert.equal(locked.shadow.querySelectorAll("button").length, 0);
});

// --- The page controller ---

const worker = { id: "mypass", url: "chrome-extension://mypass/background-loader.js" };
const origin = "https://shop.example";
const show = {
  type: "cardSaveShow", cardId: "one", pageUrl: landingUrl, origin, brand: "Visa", last4: "4242", expiry: "08/29",
  deadlineMs: 66_000, captureDeadlineMs: 600_000,
};

function eventTarget() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const at = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (at !== -1) listeners.splice(at, 1);
    },
    dispatch(type, event = {}) {
      listeners.filter((l) => l.type === type).forEach((l) => l.fn({ isTrusted: true, ...event }));
    },
  };
}

function cardPage({ hidden = false, href = landingUrl, send, now = () => 6000 } = {}) {
  const win = Object.assign(eventTarget(), {
    navigation: eventTarget(), setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id),
  });
  const doc = Object.assign(eventTarget(), { hidden });
  const location = { href, origin, protocol: "https:" };
  const requests = [];
  const shown = [];
  const dismissed = [];
  let replies = [];
  let open = false;
  let higher = false;
  let closes = 0;
  let disposals = 0;
  const controller = createCardSavePage({
    window: win, document: doc, location, now,
    workerId: worker.id, workerUrl: worker.url, higherPriorityOpen: () => higher,
    send(msg) {
      requests.push(msg);
      if (send) return send(msg);
      return new Promise((resolve) => replies.push(resolve));
    },
    sheet: {
      show(m) { shown.push(m); open = true; return true; },
      dismiss(m) { dismissed.push(m); open = false; },
      close() { closes++; open = false; },
      isOpen: () => open,
      dispose() { disposals++; },
    },
  });
  return {
    win, doc, location, controller, requests, shown, dismissed,
    reply(value = { type: "cardSaveUnavailable" }) { replies.shift()?.(value); return settle(); },
    navigate(url, type = "currententrychange") {
      location.href = url;
      (type === "currententrychange" ? win.navigation : win).dispatch(type);
    },
    setHigher(value) { higher = value; },
    setHidden(value) { doc.hidden = value; doc.dispatch("visibilitychange"); },
    closes: () => closes, disposals: () => disposals,
  };
}

test("the page asks on start, on route change and on retry, one at a time", async () => {
  const p = cardPage();
  p.controller.start();
  p.controller.start();
  assert.deepEqual(p.requests, [{ type: "cardSaveRequest", url: landingUrl }]);
  // A trigger while a request is in flight is sent once after it.
  p.win.dispatch("focus");
  p.win.dispatch("focus");
  assert.equal(p.requests.length, 1);
  await p.reply();
  assert.equal(p.requests.length, 2);
  await p.reply();

  assert.equal(p.controller.handleMessage(show, worker)?.type, "cardSaveMounted");
  p.navigate("https://shop.example/order/1");
  assert.deepEqual(p.dismissed, [{ cardId: "one" }]);
  assert.deepEqual(p.requests.at(-1), { type: "cardSaveRequest", url: "https://shop.example/order/1" });
  await p.reply();

  const count = p.requests.length;
  p.controller.handleMessage({ type: "cardSaveRetry", pageUrl: landingUrl, origin }, worker);
  assert.equal(p.requests.length, count);
  p.controller.handleMessage({ type: "cardSaveRetry", pageUrl: "https://shop.example/order/1", origin }, worker);
  assert.equal(p.requests.length, count + 1);
  await p.reply();
  p.win.dispatch("focus", { isTrusted: false });
  p.doc.dispatch("visibilitychange", { isTrusted: false });
  assert.equal(p.requests.length, count + 1);
});

test("focus and visibility on an unchanged route wake the worker at most once per 30 seconds", async () => {
  let clock = 6000;
  const p = cardPage({ now: () => clock });
  p.controller.start();
  await p.reply();
  p.win.dispatch("focus");
  await p.reply();
  assert.equal(p.requests.length, 2);
  clock += 29_999;
  p.win.dispatch("focus");
  p.setHidden(true);
  p.setHidden(false);
  assert.equal(p.requests.length, 2);
  // A route change still asks at once.
  p.navigate("https://shop.example/order/1");
  assert.equal(p.requests.length, 3);
  await p.reply();
  clock += 1;
  p.win.dispatch("focus");
  assert.equal(p.requests.length, 4);
});

test("a show declined while hidden retries after the activation interval", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  const p = cardPage({ hidden: true, now: () => Date.now() });
  p.controller.start();
  p.setHidden(false);
  assert.equal(p.requests.length, 1);
  // The landing hides during the lookup and declines the worker's show.
  p.doc.hidden = true;
  p.doc.dispatch("visibilitychange");
  assert.equal(p.controller.handleMessage(show, worker), undefined);
  assert.deepEqual(p.shown, []);
  await p.reply();
  t.mock.timers.tick(2000);
  p.setHidden(false);
  assert.equal(p.requests.length, 1, "the returning landing respects the throttle");
  t.mock.timers.tick(28_000);
  assert.equal(p.requests.length, 2, "the stationary landing asks again");
  assert.equal(p.controller.handleMessage({ ...show, cardId: "two" }, worker)?.type, "cardSaveMounted");
  await p.reply();
  // A further activation within the interval stays quiet.
  p.win.dispatch("focus");
  assert.equal(p.requests.length, 2);
});

test("repeated declines in one interval reach the worker and the app only once", async () => {
  assert.deepEqual(await capture(), { type: "ok" });
  let clock = 6000;
  const inflight = [];
  let p;
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    delivered.push({ tabId, message, target });
    return p.controller.handleMessage(message, worker);
  };
  p = cardPage({
    hidden: true, now: () => clock,
    send(message) {
      const reply = request(message, landed);
      inflight.push(reply);
      return reply;
    },
  });
  p.controller.start();
  const lookups = () => calls.filter(({ type }) => type === "cardExists").length;
  // The landing becomes visible, then hides before the lookup returns, five times in 25 s.
  for (let round = 0; round < 5; round++) {
    p.setHidden(false);
    p.setHidden(true);
    await Promise.all(inflight);
    await settle();
    clock += 5000;
  }
  assert.equal(p.requests.length, 1);
  assert.equal(lookups(), 1);
  assert.equal(shows().length, lookups());
  assert.ok(pending());
  // After the interval the next activation asks again and the card mounts.
  clock += 30_000;
  p.setHidden(false);
  await Promise.all(inflight);
  await settle();
  assert.equal(p.shown.length, 1);
});

test("a landing that stays visible after two hidden refusals retries without another activation", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  assert.deepEqual(await capture(), { type: "ok" });
  const p = cardPage({ hidden: true, now: () => Date.now(), send: (message) => request(message, landed) });
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    delivered.push({ tabId, message, target });
    return p.controller.handleMessage(message, worker);
  };
  p.controller.start();
  p.setHidden(false);
  p.setHidden(true);
  await settle();
  assert.equal(shows().length, 1);

  let releaseLookup;
  replies.cardExists = (_message, reply) => { releaseLookup = () => reply(status); };
  t.mock.timers.tick(2000);
  p.setHidden(false);
  await settle();
  t.mock.timers.tick(28_000);
  await settle();
  p.setHidden(true);
  releaseLookup();
  await settle();
  assert.equal(shows().length, 2);
  assert.deepEqual(p.shown, []);
  assert.ok(pending());

  replies.cardExists = status;
  t.mock.timers.tick(1);
  p.setHidden(false);
  p.win.dispatch("focus");
  t.mock.timers.tick(29_998);
  await settle();
  assert.equal(p.requests.length, 2);
  assert.equal(calls.filter(({ type }) => type === "cardExists").length, 2);

  t.mock.timers.tick(1);
  await settle();
  assert.equal(p.shown.length, 1, "the stationary landing mounts at the end of the throttle interval");
  assert.equal(p.requests.length, 3);
  assert.equal(calls.filter(({ type }) => type === "cardExists").length, 3);
  assert.deepEqual(await receipt(), { type: "ok" });
  assert.equal(pending(), undefined);
  p.win.dispatch("focus");
  await settle();
  assert.equal(p.requests.length, 3);
});

test("a refused show survives query and fragment rewrites while the landing is hidden", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  assert.deepEqual(await capture(), { type: "ok" });
  const p = cardPage({ hidden: true, now: () => Date.now(), send: (msg) => request(msg, frames.get(7)) });
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    delivered.push({ tabId, message, target });
    return p.controller.handleMessage(message, worker);
  };
  p.controller.start();
  p.setHidden(false);
  p.setHidden(true);
  await settle();
  assert.equal(shows().length, 1);
  assert.deepEqual(p.shown, []);
  assert.ok(pending());

  p.navigate(landingUrl + "?utm=x");
  const rewritten = landingUrl + "?utm=x#receipt";
  p.navigate(rewritten, "hashchange");
  frames.set(7, { ...landed, url: rewritten });
  t.mock.timers.tick(1000);
  p.setHidden(false);
  p.win.dispatch("focus");
  t.mock.timers.tick(28_999);
  await settle();
  assert.equal(p.requests.length, 1);
  assert.equal(calls.filter(({ type }) => type === "cardExists").length, 1);

  t.mock.timers.tick(1);
  await settle();
  assert.equal(p.shown.length, 1, "the rewritten landing mounts without another activation");
  assert.deepEqual(p.requests.at(-1), { type: "cardSaveRequest", url: rewritten });
  assert.equal(p.requests.length, 2);
  assert.equal(calls.filter(({ type }) => type === "cardExists").length, 2);
  assert.deepEqual(await receipt(frames.get(7)), { type: "ok" });
  assert.equal(pending(), undefined);
});

for (const returnDelay of [1000, 30_000]) {
  test(`a route request skipped while hidden runs when the landing returns after ${returnDelay} ms`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
    const p = cardPage({ hidden: true, now: () => Date.now() });
    p.controller.start();
    p.setHidden(false);
    await p.reply();
    p.setHidden(true);
    const newPath = "https://shop.example/receipt";
    p.navigate(newPath);
    t.mock.timers.tick(returnDelay);
    assert.equal(p.requests.length, 1);
    p.setHidden(false);
    if (returnDelay < 30_000) {
      assert.equal(p.requests.length, 1);
      t.mock.timers.tick(30_000 - returnDelay);
    }
    assert.deepEqual(p.requests.slice(1), [{ type: "cardSaveRequest", url: newPath }]);
    await p.reply();
  });
}

test("a trailing activation uses a URL changed without a navigation event", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  const p = cardPage({ hidden: true, now: () => Date.now() });
  p.controller.start();
  p.setHidden(false);
  p.setHidden(true);
  assert.equal(p.controller.handleMessage(show, worker), undefined);
  await p.reply();
  p.setHidden(false);
  const rewritten = landingUrl + "?order=1";
  p.location.href = rewritten;
  t.mock.timers.tick(29_999);
  assert.equal(p.requests.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(p.requests.slice(1), [{ type: "cardSaveRequest", url: rewritten }]);
  await p.reply();
});

test("a show declined for a higher-priority sheet retries after it closes without a focus event", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  const p = cardPage({ now: () => Date.now() });
  p.controller.start();
  p.setHigher(true);
  assert.equal(p.controller.handleMessage(show, worker), undefined);
  await p.reply();
  p.setHigher(false);
  t.mock.timers.tick(30_000);
  assert.equal(p.requests.length, 2);
  assert.equal(p.controller.handleMessage({ ...show, cardId: "two" }, worker)?.type, "cardSaveMounted");
  await p.reply();
});

test("a worker retry delivered while hidden is retained for the next visible attempt", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  const p = cardPage({ hidden: true, now: () => Date.now() });
  p.controller.start();
  p.setHidden(false);
  await p.reply({ type: "cardSaveWaiting" });
  p.setHidden(true);
  p.controller.handleMessage({ type: "cardSaveRetry", pageUrl: landingUrl, origin }, worker);
  assert.equal(p.requests.length, 1);
  p.setHidden(false);
  t.mock.timers.tick(29_999);
  assert.equal(p.requests.length, 1);
  t.mock.timers.tick(1);
  assert.equal(p.requests.length, 2);
  await p.reply();
});

for (const departure of ["hidden", "pagehide", "route change", "dispose"]) {
  test(`a trailing activation is cancelled on ${departure}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
    const p = cardPage({ hidden: true, now: () => Date.now() });
    p.controller.start();
    p.setHidden(false);
    p.setHidden(true);
    assert.equal(p.controller.handleMessage(show, worker), undefined);
    await p.reply();
    p.setHidden(false);
    t.mock.timers.tick(29_999);
    assert.equal(p.requests.length, 1);

    if (departure === "hidden") p.setHidden(true);
    if (departure === "pagehide") p.win.dispatch("pagehide");
    if (departure === "route change") {
      p.navigate("https://shop.example/account");
      await p.reply();
    }
    if (departure === "dispose") p.controller.dispose();
    t.mock.timers.tick(1);
    assert.equal(p.requests.length, departure === "route change" ? 2 : 1);

    if (departure === "hidden") p.setHidden(false);
    if (departure === "pagehide") p.win.dispatch("pageshow", { persisted: true });
    if (departure === "hidden" || departure === "pagehide") {
      assert.equal(p.requests.length, 2, "returning to the same document can still retry");
      await p.reply();
    }
  });
}

test("activation on an unrelated HTTPS tab never schedules a trailing retry or native lookup", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  assert.deepEqual(await capture(), { type: "ok" });
  const sender = page("https://shop.example/account", { tab: { id: 8, windowId: 1 } });
  const p = cardPage({ hidden: true, href: sender.url, now: () => Date.now(), send: (msg) => request(msg, sender) });
  p.controller.start();
  p.setHidden(false);
  await settle();
  p.win.dispatch("focus");
  p.setHidden(true);
  p.setHidden(false);
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(p.requests.length, 1);
  assert.equal(calls.filter(({ type }) => type === "cardExists").length, 0);
  assert.deepEqual(shows(), []);
  assert.ok(pending());
});

test("a show delivered at the capture deadline cannot mount even if the lookup finished in time", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 6000 });
  assert.deepEqual(await capture(), { type: "ok" });
  const p = cardPage({ now: () => Date.now(), send: (message) => request(message, landed) });
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    delivered.push({ tabId, message, target });
    if (message.type === "cardSaveShow") t.mock.timers.tick(1);
    return p.controller.handleMessage(message, worker);
  };
  t.mock.timers.tick(599_999);
  p.controller.start();
  await settle();
  assert.equal(shows().length, 1);
  assert.equal(Date.now(), pending().capturedAt + 600_000);
  assert.deepEqual(p.shown, []);
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.equal(pending(), undefined);
  assert.equal(calls.filter(({ type }) => type === "cardExists").length, 1);
});

test("a hidden page asks when it becomes visible, and popstate and hashchange count as route changes", async () => {
  const p = cardPage({ hidden: true });
  p.controller.start();
  assert.deepEqual(p.requests, []);
  p.setHidden(false);
  assert.equal(p.requests.length, 1);
  await p.reply();
  p.navigate("https://shop.example/thanks#done", "hashchange");
  assert.equal(p.requests.at(-1).url, "https://shop.example/thanks#done");
  await p.reply();
  p.navigate("https://shop.example/receipt", "popstate");
  assert.equal(p.requests.at(-1).url, "https://shop.example/receipt");
});

test("a query or fragment rewrite on the landing document keeps the mounted card", async () => {
  const p = cardPage({ href: landingUrl + "?order=1" });
  p.controller.start();
  await p.reply();
  assert.equal(p.controller.handleMessage({ ...show, pageUrl: landingUrl + "?order=1" }, worker)?.type, "cardSaveMounted");
  p.navigate(landingUrl);
  p.navigate(landingUrl + "#receipt", "hashchange");
  assert.deepEqual(p.dismissed, []);
  p.navigate("https://shop.example/account");
  assert.deepEqual(p.dismissed, [{ cardId: "one" }]);
});

test("a show for another page, a seen card id, a hidden page or a higher-priority sheet is declined", async () => {
  const p = cardPage();
  p.controller.start();
  await p.reply();
  for (const message of [
    { ...show, pageUrl: "https://shop.example/other" },
    { ...show, origin: "https://other.example" },
    { ...show, deadlineMs: 6000 },
    { ...show, cardId: "" },
  ]) assert.equal(p.controller.handleMessage(message, worker), undefined);
  assert.equal(p.controller.handleMessage(show, { ...worker, tab: { id: 7 } }), undefined);
  assert.equal(p.controller.handleMessage(show, { ...worker, url: "chrome-extension://mypass/popup.html" }), undefined);
  p.setHigher(true);
  assert.equal(p.controller.handleMessage(show, worker), undefined);
  p.setHigher(false);
  p.doc.hidden = true;
  assert.equal(p.controller.handleMessage(show, worker), undefined);
  p.doc.hidden = false;
  assert.deepEqual(p.shown, []);
  assert.deepEqual(p.controller.handleMessage(show, worker), { type: "cardSaveMounted", cardId: "one" });
  assert.equal(p.controller.isOpen(), true);
  p.controller.handleMessage({ type: "cardSaveDismiss", cardId: "one" }, worker);
  assert.equal(p.controller.handleMessage(show, worker), undefined);
  assert.equal(p.shown.length, 1);
});

test("a worker dismissal closes the mounted card, and preemption closes it through the sheet", async () => {
  const p = cardPage();
  p.controller.start();
  await p.reply();
  p.controller.handleMessage(show, worker);
  p.controller.handleMessage({ type: "cardSaveDismiss", cardId: "other" }, worker);
  assert.deepEqual(p.dismissed, []);
  p.controller.handleMessage({ type: "cardSaveDismiss", cardId: "one", reason: "locked" }, worker);
  assert.deepEqual(p.dismissed, [{ cardId: "one", reason: "locked" }]);
  p.controller.handleMessage({ ...show, cardId: "two" }, worker);
  p.controller.preempt();
  assert.equal(p.closes(), 1);
  assert.equal(p.controller.isOpen(), false);
  p.controller.preempt();
  assert.equal(p.closes(), 1);
  p.controller.dispose();
  assert.equal(p.disposals(), 1);
  assert.equal(p.win.listeners.length + p.win.navigation.listeners.length + p.doc.listeners.length, 0);
});

test("a higher-priority sheet arriving after the card is shown pushes it aside", async () => {
  // The real sheet under the page controller: preemption reports preempted to the worker.
  const h = sheet();
  const p = createCardSavePage({
    window: Object.assign(eventTarget(), { navigation: eventTarget() }), document: h.document,
    location: { href: landingUrl, origin, protocol: "https:" }, now: () => 0,
    workerId: worker.id, workerUrl: worker.url, higherPriorityOpen: () => false,
    send: () => Promise.resolve({ type: "cardSaveUnavailable" }), sheet: h.controller,
  });
  p.start();
  assert.equal(p.handleMessage({ ...show, deadlineMs: 60_000 }, worker)?.type, "cardSaveMounted");
  assert.equal(p.isOpen(), true);
  p.preempt();
  assert.equal(h.host.isConnected, false);
  assert.deepEqual(h.sent, [{ type: "cardSaveAction", cardId: "one", action: "preempted" }]);
  assert.equal(p.isOpen(), false);
});

test("the content script wires the card page under every higher-priority sheet", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  // Task 5 carry-over: the number is not read before the settings have loaded, and a failed
  // read keeps the card features off.
  assert.match(source, /enabled: \(\) => autofillSettingsReady && cardSettings\.on\(\)/);
  assert.match(source, /function cardFeatureOn\(\) \{\s*return runsHere\('cardIcon'\) && cardSettings\.on\(\)/);
  assert.ok(!source.includes("pageAutofillSettings.showCards"));
  assert.equal(source.match(/apply\(null, false\);/g)?.length, 2);
  assert.match(source, /if \(read\) cardSettings\.read\(value\?\.\[key\]\);\s*else cardSettings\.failed\(\);/);
  assert.match(source, /if \(!changes\[key\]\) return;\s*cardSettings\.read\(changes\[key\]\.newValue\);/);
  assert.match(source, /const preemptPageCards = \(\) => \{\s*socialSaveCardPage\?\.preempt\(\);\s*cardSavePage\?\.preempt\(\);/);
  assert.ok(source.includes("passkeySheet.show(message, preemptPageCards)"));
  assert.ok(source.includes("offerPage?.handleMessage(message, _sender, preemptPageCards)"));
  assert.match(source, /socialSaveCardMounted'\) \{\s*cardSavePage\?\.preempt\(\);\s*loginSaveSheet\?\.close\(\)/);
  assert.match(source, /passkeySheet\?\.isOpen\(\) === true \|\| offerPage\?\.isOpen\(\) === true\s*\|\| socialSaveCardPage\?\.isOpen\(\) === true/);
  assert.ok(source.includes("cardSavePage?.dispose()"));
});

test("the card features stay off until a successful settings read reports cards on", () => {
  const gate = createCardSettingsGate(normalizeAutofillSettings);
  assert.equal(gate.on(), false);
  gate.failed();
  assert.equal(gate.on(), false, "a failed read must not fall back to the default showCards: true");
  gate.read(undefined);
  assert.equal(gate.on(), true, "a successful read without stored settings uses the default");
  gate.read({ showCards: false });
  assert.equal(gate.on(), false);
  gate.read({ showCards: true });
  assert.equal(gate.on(), true);
  gate.failed();
  assert.equal(gate.on(), false);
});

// --- The worker ---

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
  request({ type: "cardCapture", url: sender.url, number, holder: "Alice", expiry: "08/29", ...extra }, sender);
const landing = (sender = landed) => request({ type: "cardSaveRequest", url: sender.url }, sender);

let local, session, calls, delivered, frames, replies;
const pending = (tabId = 7) => session[pendingKey]?.[tabId];
const shows = () => delivered.filter(({ message }) => message.type === "cardSaveShow");
const lastCardId = () => shows().at(-1)?.message.cardId;
const area = (store) => ({
  get(keys, cb) {
    cb(structuredClone(Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]))));
  },
  set(data, cb) { Object.assign(store, structuredClone(data)); cb?.(); },
  remove(k, cb) { delete store[k]; cb?.(); },
});
const receipt = (sender = landed, cardId = lastCardId()) => request({ type: "cardSaveVisible", cardId }, sender);
const act = (name, sender = landed, cardId = lastCardId()) => request({ type: "cardSaveAction", cardId, action: name }, sender);

async function shownCard({ seen = true } = {}) {
  assert.deepEqual(await capture(), { type: "ok" });
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  if (seen) assert.deepEqual(await receipt(), { type: "ok" });
}

beforeEach(() => {
  local = { pairingSecret: "proof" };
  session = {};
  calls = [];
  delivered = [];
  frames = new Map([[7, landed]]);
  replies = { cardExists: status, saveCard: { type: "cardSaved" } };
  chrome.storage.local = area(local);
  chrome.storage.session = area(session);
  chrome.alarms.create = async () => {};
  chrome.alarms.clear = async () => {};
  chrome.webNavigation.getFrame = async ({ tabId }) => frames.get(tabId);
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    delivered.push({ tabId, message, target });
    if (message.type === "cardSaveShow") return { type: "cardSaveMounted", cardId: message.cardId };
    if (message.type === "autofillOfferShow") return { type: "autofillOfferMounted", sheetId: message.sheetId };
  };
  chrome.runtime.sendNativeMessage = (_host, message, reply) => {
    calls.push(message);
    const answer = replies[message.type] ?? replies.default ?? { type: "error" };
    if (typeof answer === "function") answer(message, reply);
    else reply(answer);
  };
  background.resetSocialSignInStateForTests();
  background.resetPaymentCardStateForTests();
});
afterEach(() => {
  background.resetPaymentCardStateForTests();
  background.resetSocialSignInStateForTests();
});

test("the pending card is consumed by the visible receipt, not by the mount", async () => {
  await shownCard({ seen: false });
  assert.ok(pending());
  assert.deepEqual(await receipt(page(landingUrl, { documentId: "other" })), { type: "cardSaveUnavailable" });
  assert.ok(pending());
  assert.deepEqual(await receipt(), { type: "ok" });
  assert.equal(pending(), undefined);
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.equal(shows().length, 1);
});

test("save sends saveCard with the lookup binding and drops the number", async () => {
  await shownCard();
  assert.deepEqual(await act("save"), { type: "ok", outcome: "saved" });
  assert.deepEqual(calls.at(-1), {
    type: "saveCard", number, holder: "Alice", expiry: "08/29", url: landingUrl, vaultBinding: "b", pairing: "proof",
  });
  assert.ok(!JSON.stringify(session).includes(number));
  assert.ok(!JSON.stringify(local).includes(number));
  assert.ok(!delivered.some(({ message }) => JSON.stringify(message).includes(number)));
  assert.deepEqual(await act("save"), { type: "cardSaveUnavailable" });
  assert.equal(calls.filter(({ type }) => type === "saveCard").length, 1);
  // The sheet is retired without a dismiss: the page closes on the action reply.
  assert.equal(delivered.filter(({ message }) => message.type === "cardSaveDismiss").length, 0);
});

test("save omits an empty holder and expiry and reports an existing card", async () => {
  replies.saveCard = { type: "cardAlreadySaved" };
  assert.deepEqual(await capture(checkout, { holder: "", expiry: "" }), { type: "ok" });
  await landing();
  await receipt();
  assert.deepEqual(await act("save"), { type: "ok", outcome: "alreadySaved" });
  assert.deepEqual(calls.at(-1), { type: "saveCard", number, url: landingUrl, vaultBinding: "b", pairing: "proof" });
});

test("save normalizes a holder recovered from an older pending capture", async () => {
  await capture();
  session[pendingKey][7].holder = "Alice\t Zero\u200bwidth";
  background.resetPaymentCardStateForTests();
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  assert.deepEqual(await receipt(), { type: "ok" });
  assert.deepEqual(await act("save"), { type: "ok", outcome: "saved" });
  assert.equal(calls.at(-1).holder, "Alice Zerowidth");
});

test("save and never need the visible receipt", async () => {
  await shownCard({ seen: false });
  assert.deepEqual(await act("save"), { type: "cardSaveUnavailable" });
  assert.deepEqual(await act("never"), { type: "cardSaveUnavailable" });
  assert.ok(!calls.some(({ type }) => type === "saveCard"));
  assert.equal(local[neverKey], undefined);
});

test("stale binding or locked save answers locked", async () => {
  for (const reply of [{ type: "cardSaveStale" }, { type: "locked" }]) {
    replies.saveCard = reply;
    await shownCard();
    assert.deepEqual(await act("save"), { type: "locked" });
    background.resetPaymentCardStateForTests();
  }
  replies.saveCard = { type: "error", message: "boom" };
  await shownCard();
  assert.deepEqual(await act("save"), { type: "cardSaveUnavailable" });
});

test("never stores the lookup site and not now stores nothing", async () => {
  await shownCard();
  const before = structuredClone(local);
  assert.deepEqual(await act("notNow"), { type: "ok" });
  assert.deepEqual(local, before);

  local[neverKey] = ["other.example"];
  await shownCard();
  assert.deepEqual(await act("never"), { type: "ok" });
  assert.deepEqual(local[neverKey], ["other.example", "shop.example"]);
  assert.deepEqual(await capture(page("https://pay.shop.example/checkout")), { type: "cardCaptureRefused" });
});

test("not now, close and expiry before the receipt drop the pending card; unavailable keeps it", async () => {
  for (const name of ["notNow", "close"]) {
    await shownCard({ seen: false });
    assert.deepEqual(await act(name), { type: "ok" });
    assert.equal(pending(), undefined);
  }
  await shownCard({ seen: false });
  assert.deepEqual(await act("unavailable"), { type: "ok" });
  assert.ok(pending());
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  assert.equal(shows().length, 4);
});

test("the sheet's deadline drops an unseen capture, so it is not offered again", async () => {
  const realNow = Date.now;
  await shownCard({ seen: false });
  const { deadlineMs } = shows().at(-1).message;
  Date.now = () => deadlineMs;
  try {
    assert.deepEqual(await act("close"), { type: "cardSaveUnavailable" });
    await settle();
    assert.equal(pending(), undefined);
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  } finally {
    Date.now = realNow;
  }
  assert.equal(shows().length, 1);
});

test("a navigation that retires the sheet at its deadline drops the unseen capture", async () => {
  const realNow = Date.now;
  await shownCard({ seen: false });
  const { deadlineMs } = shows().at(-1).message;
  const next = page(landingUrl, { documentId: "next" });
  Date.now = () => deadlineMs;
  try {
    events.onCommitted.emit({ tabId: 7, frameId: 0, url: landingUrl, documentId: "next" });
    frames.set(7, next);
    await settle();
    assert.equal(pending(), undefined);
    assert.deepEqual(await landing(next), { type: "cardSaveUnavailable" });
  } finally {
    Date.now = realNow;
  }
  assert.equal(shows().length, 1);
});

test("a show refused at its provisional deadline keeps the capture for its own lifetime", async () => {
  const realNow = Date.now;
  assert.deepEqual(await capture(), { type: "ok" });
  const deliver = chrome.tabs.sendMessage;
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    if (message.type !== "cardSaveShow") return deliver(tabId, message, target);
    delivered.push({ tabId, message, target });
    // The page refuses the show just as the provisional sheet deadline passes.
    Date.now = () => message.deadlineMs;
    return undefined;
  };
  try {
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
    await settle();
  } finally {
    Date.now = realNow;
    chrome.tabs.sendMessage = deliver;
  }
  assert.ok(pending(), "a sheet that never mounted does not end the capture");
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  assert.equal(shows().length, 2);
});

test("the sheet's expiry timer drops an unseen capture, so it is not offered again", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await shownCard({ seen: false });
    assert.ok(pending());
    mock.timers.tick(60_000);
    await settle();
    await settle();
  } finally {
    mock.timers.reset();
  }
  assert.ok(delivered.some(({ message }) => message.type === "cardSaveDismiss"));
  assert.equal(pending(), undefined);
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
  assert.equal(shows().length, 1);
});

test("an accepted receipt consumes the capture even when an unavailable or preempted action races it", async () => {
  for (const name of ["unavailable", "preempted"]) {
    await shownCard({ seen: false });
    const [seen, acted] = await Promise.all([receipt(), act(name)]);
    assert.deepEqual(acted, { type: "ok" });
    assert.deepEqual(seen, { type: "cardSaveUnavailable" });
    assert.equal(pending(), undefined, `${name}: the receipt counts as the one show`);
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
    assert.equal(delivered.filter(({ message }) => message.type === "cardSaveRetry").length, 0);
    background.resetPaymentCardStateForTests();
  }
  assert.equal(shows().length, 2);
});

test("a preempted unseen card is retried even when the winning sheet closed before the action arrived", async () => {
  await shownCard({ seen: false });
  // No higher-priority sheet remains when the page's preemption report is processed.
  assert.deepEqual(await act("preempted"), { type: "ok" });
  assert.ok(pending());
  await settle();
  await settle();
  const retry = delivered.find(({ message }) => message.type === "cardSaveRetry");
  assert.deepEqual(retry?.message, { type: "cardSaveRetry", pageUrl: landingUrl, origin: landed.origin });
  assert.deepEqual(await landing(), { type: "cardSaveMounted" });
  assert.equal(shows().length, 2);
});

test("actions from another document or path are refused and the sheet stays claimable", async () => {
  await shownCard();
  for (const sender of [
    page(landingUrl, { documentId: "other" }), page("https://shop.example/elsewhere", { documentId: "landing" }),
    page(landingUrl, { documentId: "landing", tab: { id: 8, windowId: 1 } }),
  ]) assert.deepEqual(await act("never", sender), { type: "cardSaveUnavailable" });
  assert.deepEqual(await act("never", landed, "forged"), { type: "cardSaveUnavailable" });
  assert.deepEqual(await act("bogus"), { type: "cardSaveUnavailable" });
  assert.equal(local[neverKey], undefined);
  assert.deepEqual(await act("never"), { type: "ok" });
});

test("a query rewrite after load keeps the sheet; a path change before the receipt re-offers the card", async () => {
  await shownCard({ seen: false });
  const cardId = lastCardId();
  events.onHistoryStateUpdated.emit({ tabId: 7, frameId: 0, url: landingUrl + "?utm=x", documentId: "landing" });
  events.onReferenceFragmentUpdated.emit({ tabId: 7, frameId: 0, url: landingUrl + "#receipt", documentId: "landing" });
  const rewritten = page(landingUrl + "#receipt", { documentId: "landing" });
  assert.deepEqual(await receipt(rewritten, cardId), { type: "ok" });
  assert.deepEqual(await act("notNow", rewritten, cardId), { type: "ok" });

  background.resetPaymentCardStateForTests();
  await shownCard({ seen: false });
  events.onHistoryStateUpdated.emit({ tabId: 7, frameId: 0, url: "https://shop.example/order/1", documentId: "landing" });
  assert.ok(delivered.some(({ message }) => message.type === "cardSaveDismiss"));
  assert.ok(pending());
  const moved = page("https://shop.example/order/1", { documentId: "landing" });
  frames.set(7, moved);
  assert.deepEqual(await landing(moved), { type: "cardSaveMounted" });
  assert.equal(shows().at(-1).message.pageUrl, "https://shop.example/order/1");
});

test("a request from a new route replaces a stale sheet the navigation event has not retired yet", async () => {
  await shownCard({ seen: false });
  const moved = page("https://shop.example/order/1", { documentId: "landing" });
  frames.set(7, moved);
  assert.deepEqual(await landing(moved), { type: "cardSaveMounted" });
  assert.equal(shows().length, 2);
});

test("a higher-priority sheet after the show defers an unseen card and retries when it ends", async () => {
  await shownCard({ seen: false });
  let finishOffer;
  chrome.tabs.query = (_query, reply) => { finishOffer = () => reply([]); };
  const offer = request({ type: "autofillOfferRequest" }, landed);
  await settle();
  assert.equal(typeof finishOffer, "function");
  // The page closed the card under the offer and reported it preempted.
  assert.deepEqual(await act("preempted"), { type: "ok" });
  assert.ok(pending());
  assert.equal(delivered.filter(({ message }) => message.type === "cardSaveRetry").length, 0);
  finishOffer();
  await offer;
  await settle();
  await settle();
  const retry = delivered.find(({ message }) => message.type === "cardSaveRetry");
  assert.deepEqual(retry?.message, { type: "cardSaveRetry", pageUrl: landingUrl, origin: landed.origin });

  background.resetPaymentCardStateForTests();
  await shownCard({ seen: false });
  // A receipt that meets a higher-priority sheet still counts as the one show.
  session[background.PENDING_KEY] = { requestId: "passkey", sheet: { tabId: 7 } };
  assert.deepEqual(await receipt(), { type: "cardSaveUnavailable" });
  assert.equal(pending(), undefined);
  delete session[background.PENDING_KEY];
  assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
});

test("a seen card pushed aside is not offered again", async () => {
  for (const name of ["unavailable", "preempted"]) {
    await shownCard();
    assert.deepEqual(await act(name), { type: "ok" });
    assert.equal(pending(), undefined);
    assert.deepEqual(await landing(), { type: "cardSaveUnavailable" });
    background.resetPaymentCardStateForTests();
  }
});

test("a lock while the card is shown dismisses it with the locked reason", async () => {
  replies.default = { type: "unlocked" };
  await request({ type: "getUnlockOptions" }, popup);
  await shownCard();
  replies.default = { type: "locked" };
  await request({ type: "getUnlockOptions" }, popup);
  const dismissal = delivered.find(({ message }) => message.type === "cardSaveDismiss");
  assert.equal(dismissal?.message.reason, "locked");
  assert.deepEqual(await act("never"), { type: "cardSaveUnavailable" });
});

test("clearing site exceptions also clears the card never list", async () => {
  local[neverKey] = ["shop.example"];
  const reply = await request({ type: "clearSocialSignInNeverAsk" }, popup);
  assert.deepEqual(reply, { type: "ok" });
  assert.deepEqual(local[neverKey], []);
});

test("the card path no longer passes its staleness check as the autofill offer flag", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  assert.ok(!source.includes("liveSocialSaveDocument"));
  const lookup = source.slice(source.indexOf('type: "cardExists"'), source.indexOf("const sheet = await withPaymentCardStore"));
  assert.ok(lookup.length > 0);
  assert.ok(!/\}\),\s*stillCurrent\);/.test(lookup));
});
