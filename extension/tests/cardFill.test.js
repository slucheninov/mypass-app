// The card number field menu and fill: the worker routes (sender, setting, sanitized replies) and
// the content helpers (panel routing, latest-selection filler, frame policy).
const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");

const extensionUrl = (file) => `chrome-extension://test/${file}`;
const page = (url, extra = {}) => ({
  id: "test", url, origin: new URL(url).origin, tab: { id: 7, windowId: 1 },
  frameId: 0, documentId: "doc", documentLifecycle: "active", ...extra,
});
let nativeCalls, local, replies, connect;
global.chrome = { runtime: {
  id: "test", getURL: extensionUrl, onMessage: { addListener() {} },
  onConnect: { addListener(listener) { connect = listener; } },
} };

const { handleRuntimeMessage, resetActionIconStateForTests } = require("../background.js");
const { chooseCardPanel, createCardFiller, isFeatureEnabledInFrame } = require("../content.js");

function area(store) {
  return {
    get: (keys, callback) => {
      const list = Array.isArray(keys) ? keys : [keys];
      callback(Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]])));
    },
    set: (value, callback) => { Object.assign(store, value); callback && callback(); },
    remove: (keys, callback) => { for (const k of [].concat(keys)) delete store[k]; callback && callback(); },
  };
}

beforeEach(() => {
  nativeCalls = [];
  local = { pairingSecret: "proof" };
  replies = [];
  chrome.runtime.sendNativeMessage = (_, message, callback) => {
    nativeCalls.push(message);
    callback(replies.length ? replies.shift() : { type: "error", message: "unexpected" });
  };
  chrome.action = { setIcon: async () => {} };
  chrome.storage = { local: area(local), session: area({}) };
  resetActionIconStateForTests();
});

function request(message, sender) {
  return new Promise((resolve) => {
    if (!handleRuntimeMessage(message, sender, resolve)) resolve("refused");
  });
}

const sender = page("https://shop.example/checkout?step=pay");
const ID = "card-v1:binding:0123456789abcdef0123456789abcdef";
const unauthorized = { type: "error", code: "card_unauthorized" };
const disabled = { type: "error", code: "card_disabled" };
const unavailable = { type: "error", code: "card_unavailable" };
const suggestions = (from = sender, url = from.url) => request({ type: "getCardSuggestions", url }, from);
const fill = (id = ID, from = sender, url = from.url) => request({ type: "fillCard", id, url }, from);

test("card suggestions require the https top frame and showCards", async () => {
  for (const [from, url] of [
    [page(sender.url, { frameId: 3 }), sender.url],
    [page("http://shop.example/checkout"), "http://shop.example/checkout"],
    [sender, "https://other.example/checkout"],
    [page(sender.url, { documentId: undefined }), sender.url],
  ]) {
    assert.deepEqual(await suggestions(from, url), unauthorized, `${from.url} ${from.frameId} ${url}`);
    assert.deepEqual(await fill(ID, from, url), unauthorized, `${from.url} ${from.frameId} ${url}`);
  }
  local.mypassAutofillSettings = { showCards: false };
  assert.deepEqual(await suggestions(), disabled);
  assert.deepEqual(await fill(), disabled);
  assert.deepEqual(nativeCalls, []);

  // Re-read per request: turning the setting back on takes effect at once.
  local.mypassAutofillSettings = { showCards: true };
  replies = [{ type: "cardList", cards: [] }];
  assert.deepEqual(await suggestions(), { type: "cardList", cards: [] });
  assert.equal(nativeCalls.length, 1);
});

for (const [label, attempt, reply] of [
  ["suggestions", suggestions, { type: "cardList", cards: [] }],
  ["fill", fill, { type: "card", card: { id: ID, number: "4242424242424242" } }],
]) test(`card ${label} stays off when the settings read fails`, async () => {
  const read = chrome.storage.local.get;
  chrome.storage.local.get = (keys, callback) => {
    if (![].concat(keys).includes("mypassAutofillSettings")) return read(keys, callback);
    chrome.runtime.lastError = { message: "storage read failed" };
    try { callback({}); } finally { delete chrome.runtime.lastError; }
  };
  assert.deepEqual(await attempt(), disabled);
  assert.deepEqual(nativeCalls, []);
  chrome.storage.local.get = read;
  replies = [reply];
  assert.equal((await attempt()).type, reply.type);
});

test("card suggestions keep only id, brand, last4 and holder", async () => {
  const cards = Array.from({ length: 60 }, (_, index) => ({
    id: `card-v1:binding:${String(index).padStart(32, "0")}`, brand: "Visa",
    last4: String(1000 + index), holder: `Holder ${index}`, number: "4242424242424242",
  }));
  cards.unshift({ id: "card-v1:binding:short", brand: "Visa", last4: "42", holder: "Short" });
  cards.splice(2, 0, { id: "card-v1:binding:nobrand", last4: "0000", holder: "No Brand" });
  cards.splice(3, 0, { id: "login-v1:x", brand: "Visa", last4: "1111", holder: "Wrong kind" });
  cards.splice(4, 0, { id: `card-v1:${"x".repeat(200)}`, brand: "Visa", last4: "2222", holder: "Long id" });
  replies = [{ type: "cardList", cards }];
  const response = await suggestions();
  assert.equal(response.type, "cardList");
  assert.equal(response.cards.length, 50);
  for (const row of response.cards) assert.deepEqual(Object.keys(row).sort(), ["brand", "holder", "id", "last4"]);
  assert.ok(response.cards.every((row) => /^\d{4}$/.test(row.last4) && row.id.startsWith("card-v1:")));
  assert.deepEqual(response.cards[1], { id: "card-v1:binding:nobrand", brand: null, last4: "0000", holder: "No Brand" });
  assert.deepEqual(nativeCalls, [{ type: "listCards", url: sender.url, pairing: "proof" }]);

  replies = [{ type: "locked" }];
  assert.deepEqual(await suggestions(), { type: "locked" });
  replies = [{ type: "pairingRequired" }];
  assert.deepEqual(await suggestions(), { type: "pairingRequired" });
  replies = [{ type: "error", message: "card autofill requires an HTTPS URL" }];
  assert.deepEqual(await suggestions(), unavailable);
});

test("card fill answers the asking document with sanitized values", async () => {
  const card = {
    id: ID, number: "4242424242424242", holder: "Alice Example", expiry: "08/29",
    expiryMonth: 8, expiryYear: 2029, cvv: "123", pin: "9999",
  };
  replies = [{ type: "card", card }];
  // The message names another page of the same host; the bridge gets the sender's own URL.
  assert.deepEqual(await fill(ID, sender, "https://shop.example/elsewhere"), {
    type: "card",
    card: { number: card.number, holder: card.holder, expiry: "08/29", expiryMonth: 8, expiryYear: 2029, cvv: "123" },
  });
  assert.deepEqual(nativeCalls, [{ type: "fillCard", id: ID, url: sender.url, pairing: "proof" }]);

  // Absent optional values: no CVV, a free-text expiry without parts.
  replies = [{ type: "card", card: { id: ID, number: card.number, holder: "", expiry: "Aug 2029" } }];
  assert.deepEqual((await fill()).card,
    { number: card.number, holder: "", expiry: "Aug 2029", expiryMonth: null, expiryYear: null, cvv: "" });
  // Out-of-range parts and a malformed CVV are left out, never passed to the page.
  replies = [{ type: "card", card: { ...card, expiryMonth: 13, cvv: "12a" } }];
  assert.deepEqual((await fill()).card,
    { number: card.number, holder: card.holder, expiry: "08/29", expiryMonth: null, expiryYear: null, cvv: "" });

  for (const reply of [
    { type: "card", card: { ...card, id: `${ID}0` } },
    { type: "card", card: { ...card, number: "4242" } },
    { type: "card", card: { ...card, number: "4242 4242 4242 4242" } },
    { type: "card" },
    { type: "error", message: "card not found" },
  ]) {
    replies = [reply];
    assert.deepEqual(await fill(), unavailable, JSON.stringify(reply));
  }
  replies = [{ type: "locked" }];
  assert.deepEqual(await fill(), { type: "locked" });

  nativeCalls = [];
  for (const id of ["login-v1:x", `card-v1:${"x".repeat(200)}`, 7, undefined]) {
    assert.deepEqual(await request({ type: "fillCard", id, url: sender.url }, sender), unavailable);
  }
  assert.deepEqual(nativeCalls, []);
});

test("chooseCardPanel routes locked, pairing, empty and rows", () => {
  assert.deepEqual(chooseCardPanel({ type: "locked" }), { panel: "locked", entries: [] });
  assert.deepEqual(chooseCardPanel({ type: "pairingRequired" }), { panel: "pairingRequired", entries: [] });
  assert.equal(chooseCardPanel({ type: "error", code: "card_disabled" }).panel, "unavailable");
  assert.equal(chooseCardPanel(undefined).panel, "unavailable");
  assert.deepEqual(chooseCardPanel({ type: "cardList", cards: [] }), { panel: "cardEmpty", entries: [] });
  assert.deepEqual(chooseCardPanel({ type: "cardList", cards: [
    { id: "card-v1:a", brand: null, last4: "0000", holder: "" },
    { id: "card-v1:b", brand: "Visa", last4: "4242", holder: "Alice Example" },
    { id: "card-v1:c", brand: "Visa", last4: "42", holder: "Short" },
  ] }), { panel: "entries", entries: [
    { id: "card-v1:a", kind: "card", title: "Card \u2022\u2022\u2022\u2022 0000", username: "", hasTotp: false },
    { id: "card-v1:b", kind: "card", title: "Visa \u2022\u2022\u2022\u2022 4242", username: "Alice Example", hasTotp: false },
  ] });
});

test("only the latest card selection fills", () => {
  const pending = new Map();
  const writes = [];
  const filler = createCardFiller({
    send: (message, reply) => pending.set(message.id, { message, reply }),
    fill: (selection, card, stillCurrent) => writes.push([selection, card.number, stillCurrent()]),
  });
  const url = "https://shop.example/checkout";
  const live = () => true;
  assert.equal(filler({ id: "card-v1:A" }, "form", url, live), 1);
  assert.equal(filler({ id: "card-v1:B" }, "form", url, live), 2);
  assert.deepEqual(pending.get("card-v1:A").message, { type: "fillCard", id: "card-v1:A", url });
  const reply = (number) => ({ type: "card", card: { number } });
  pending.get("card-v1:B").reply(reply("2222"));
  pending.get("card-v1:A").reply(reply("1111"));
  assert.deepEqual(writes, [["form", "2222", true]]);

  // A page that changed since the click never fills, latest or not.
  let current = true;
  filler({ id: "card-v1:C" }, "form", url, () => current);
  current = false;
  pending.get("card-v1:C").reply(reply("3333"));
  // A refusal fills nothing either.
  filler({ id: "card-v1:D" }, "form", url, live);
  pending.get("card-v1:D").reply({ type: "locked" });
  assert.deepEqual(writes, [["form", "2222", true]]);
});

test("an obsolete card_stale reply leaves a newer card selection pending", () => {
  const pending = new Map();
  const writes = [];
  const filler = createCardFiller({
    send: (message, answer) => pending.set(message.id, answer),
    fill: (_selection, card) => writes.push(card.number),
  });
  const url = "https://shop.example/checkout";
  filler({ id: "card-v1:old" }, "form", url, () => true);
  filler({ id: "card-v1:new" }, "form", url, () => true);
  pending.get("card-v1:old")({ type: "error", code: "card_stale" });
  pending.get("card-v1:new")({ type: "card", card: { number: "2222" } });
  assert.deepEqual(writes, ["2222"]);
});

test("a lock the page learns of retires every pending card selection", () => {
  const { revokesCardSelections } = require("../content.js");
  for (const response of [{ type: "locked" }, { type: "pairingRequired" }, { type: "error", code: "card_stale" },
    { type: "error", code: "card_disabled" }]) {
    assert.equal(revokesCardSelections(response), true, JSON.stringify(response));
  }
  for (const response of [undefined, { type: "card" }, { type: "cardList" }, { type: "error", code: "card_unavailable" }]) {
    assert.equal(revokesCardSelections(response), false, JSON.stringify(response));
  }

  const url = "https://shop.example/checkout";
  const live = () => true;
  const card = (number) => ({ type: "card", card: { number } });
  for (const [what, earlier, learn] of [
    // An earlier request answers locked while the latest selection still waits for its card.
    ["a locked fill reply", true, (filler, pending) => pending.get("card-v1:L").reply({ type: "locked" })],
    ["a locked menu", false, (filler) => filler.invalidate()],
  ]) {
    const pending = new Map();
    const writes = [];
    const filler = createCardFiller({
      send: (message, answer) => pending.set(message.id, answer && { message, reply: answer }),
      fill: (_selection, chosen) => writes.push(chosen.number),
    });
    if (earlier) filler({ id: "card-v1:L" }, "form", url, live);
    filler({ id: "card-v1:A" }, "form", url, live);
    learn(filler, pending);
    pending.get("card-v1:A").reply(card("1111"));
    assert.deepEqual(writes, [], what);
    // A selection made after the lock is the latest again and fills.
    filler({ id: "card-v1:B" }, "form", url, live);
    pending.get("card-v1:B").reply(card("2222"));
    assert.deepEqual(writes, ["2222"], what);
  }
});

test("the card picker draws card summaries as generated content, never as page-findable text", () => {
  const { buildPanelContent, PANEL_HOST_STYLE } = require("../content.js");
  const { parseHtml } = require("./miniDom.js");
  const doc = parseHtml("<div></div>");
  const routed = chooseCardPanel({ type: "cardList", cards: [
    { id: "card-v1:a", brand: "Visa", last4: "4242", holder: "Alice Example" },
    { id: "card-v1:b", brand: "Mastercard", last4: "4444", holder: "Bob Holder" },
  ] });
  const { root, rows } = buildPanelContent(doc, routed, { onSelect() {} });
  assert.equal(rows.length, 2);
  // Blink's find-in-page searches text nodes even in a closed shadow root.
  assert.equal(root.textContent.trim(), "MyPass");
  assert.ok(rows.every((row) => row.textContent.trim() === ""));
  const labels = (row) => row.querySelectorAll("[data-label]").map((node) => node.getAttribute("data-label"));
  assert.deepEqual(labels(rows[0]), ["V", "Visa \u2022\u2022\u2022\u2022 4242", "Alice Example"]);
  assert.deepEqual(labels(rows[1]), ["M", "Mastercard \u2022\u2022\u2022\u2022 4444", "Bob Holder"]);
  assert.equal(rows[0].getAttribute("aria-label"), "Visa \u2022\u2022\u2022\u2022 4242, Alice Example");
  assert.match(PANEL_HOST_STYLE, /\[data-label\]::before\s*\{\s*content: attr\(data-label\);/);

  // Login rows keep ordinary text.
  const login = buildPanelContent(doc, { panel: "entries", entries: [
    { id: "login", kind: "login", title: "Example", username: "alice", hasTotp: false },
  ] }, { onSelect() {} });
  assert.ok(login.root.textContent.includes("Example") && login.root.textContent.includes("alice"));
  assert.equal(login.rows[0].getAttribute("aria-label"), null);
});

test("an observed lock dismisses an open card picker and leaves the unlock row available on reopen", () => {
  const { readFileSync } = require("node:fs");
  const { createRequire } = require("node:module");
  const { runInNewContext } = require("node:vm");
  const { parseHtml } = require("./miniDom.js");
  const document = parseHtml('<form><input autocomplete="cc-number" data-rect="40,40,200,30"></form>');
  const window = document.defaultView;
  window.top = window;
  window.addEventListener = () => {};
  window.requestAnimationFrame = () => 1;
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  let receive;
  let deferredReply;
  let response = { type: "cardList", cards: [{ id: ID, brand: "Visa", last4: "4242", holder: "Alice" }] };
  const content = require.resolve("../content.js");
  const load = createRequire(content);
  runInNewContext(readFileSync(content, "utf8"), {
    require(path) {
      const api = load(path);
      return path === "./shared/form-detection.js"
        ? { ...api, findLoginForm: (root = document) => api.findLoginForm(root) } : api;
    },
    document, window, location: new URL("https://shop.example/checkout"),
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    chrome: {
      runtime: {
        id: "mypass", getURL: (file) => "chrome-extension://mypass/" + file,
        onMessage: { addListener: (listener) => { receive = listener; } },
        sendMessage(message, reply) {
          if (message.type !== "getCardSuggestions") return;
          if (response) reply(response);
          else deferredReply = reply;
        },
      },
      storage: { local: { get: (_keys, reply) => reply({}) } },
    },
  });
  const icon = document.querySelector("[data-mypass-inline-icon]").shadowRoot.querySelector("button");
  const open = () => icon.dispatchEvent({ type: "click", isTrusted: true });
  const panel = () => document.querySelector("[data-mypass-inline-panel]");
  const lock = { type: "cardPickerLocked" };
  const worker = { id: "mypass", url: "chrome-extension://mypass/background-loader.js" };
  open();
  assert.ok(panel().shadowRoot.querySelector("[data-label]"));
  receive(lock, { ...worker, tab: { id: 7 } }, () => {});
  assert.ok(panel(), "a content-script sender cannot close the picker");
  receive(lock, worker, () => {});
  assert.equal(panel() === null, true, "the observed lock removes the mounted rows");
  assert.equal(icon.getAttribute("aria-expanded"), "false");
  response = { type: "locked" };
  open();
  assert.ok(panel().shadowRoot.querySelector(".unlock"));
  assert.equal(panel().shadowRoot.querySelector("[data-label]"), null);
  receive(lock, worker, () => {});
  assert.ok(panel().shadowRoot.querySelector(".unlock"));

  // A list sent shortly before the notification cannot mount data after the page sees it.
  open();
  response = null;
  open();
  receive(lock, worker, () => {});
  deferredReply({ type: "cardList", cards: [{ id: ID, last4: "4242" }] });
  assert.equal(panel(), null);

  // A notice delayed past an unlock closes only rows asked for before the lock it reports.
  // Rows asked for in the same millisecond as a notice fail closed, so let the clock move on.
  for (const start = Date.now(); Date.now() === start;);
  response = { type: "cardList", cards: [{ id: ID, brand: "Visa", last4: "4242", holder: "Alice" }] };
  open();
  assert.ok(panel().shadowRoot.querySelector("[data-label]"));
  receive({ ...lock, lockedAt: Date.now() - 60000 }, worker, () => {});
  assert.ok(panel()?.shadowRoot.querySelector("[data-label]"), "a newly authorized menu stays open");
  receive({ ...lock, lockedAt: Date.now() + 1 }, worker, () => {});
  assert.equal(panel(), null, "rows asked for before the reported lock close");
});

test("a delayed lock notice retires only card selections made before the lock", () => {
  const pending = new Map();
  const writes = [];
  const filler = createCardFiller({
    send: (message, answer) => pending.set(message.id, answer),
    fill: (_selection, card) => writes.push(card.number),
  });
  const url = "https://shop.example/checkout";
  filler({ id: "card-v1:new" }, "form", url, () => true);
  filler.invalidate(Date.now() - 60000);
  pending.get("card-v1:new")({ type: "card", card: { number: "2222" } });
  filler({ id: "card-v1:old" }, "form", url, () => true);
  filler.invalidate(Date.now() + 1);
  pending.get("card-v1:old")({ type: "card", card: { number: "1111" } });
  assert.deepEqual(writes, ["2222"]);
});

test("password visibility tracking never reads a masked card code, on a sweep or as it is typed", () => {
  const { readFileSync } = require("node:fs");
  const { createRequire } = require("node:module");
  const { runInNewContext } = require("node:vm");
  const { parseHtml } = require("./miniDom.js");
  const document = parseHtml(`<form><label>Card number<input id="number" autocomplete="cc-number" data-rect="40,40,200,30"></label>
    <label>CVV (3 digits)<input type="password" id="cvc" autocomplete="new-password" data-rect="40,80,60,30"></label></form>
    <form><input type="password" id="pw" data-rect="40,140,200,30"></form>`);
  const window = document.defaultView;
  window.top = window;
  window.addEventListener = () => {};
  window.requestAnimationFrame = () => 1;
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  const reads = [];
  for (const id of ["cvc", "pw"]) {
    let value = "123";
    Object.defineProperty(document.getElementById(id), "value", {
      get() { reads.push(id); return value; },
      set(next) { value = next; },
    });
  }
  const content = require.resolve("../content.js");
  const load = createRequire(content);
  runInNewContext(readFileSync(content, "utf8"), {
    require(path) {
      const api = load(path);
      return path === "./shared/form-detection.js"
        ? { ...api, findLoginForm: (root = document) => api.findLoginForm(root) } : api;
    },
    document, window, location: new URL("https://shop.example/checkout"),
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    chrome: {
      runtime: {
        id: "mypass", getURL: (file) => "chrome-extension://mypass/" + file,
        onMessage: { addListener: () => {} },
        sendMessage() {},
      },
      storage: { local: { get: (_keys, reply) => reply({}) } },
    },
  });
  assert.ok(document.querySelector("[data-mypass-inline-icon]"), "the sweep ran");
  assert.ok(reads.includes("pw"), "an ordinary password field is still tracked");
  for (const id of ["cvc", "pw"]) document.getElementById(id).dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(reads.filter((id) => id === "pw").length >= 2, true, "typing into a password is tracked");
  assert.deepEqual(reads.filter((id) => id === "cvc"), []);
});

test("card icon runs in the top frame only", () => {
  assert.equal(isFeatureEnabledInFrame("cardIcon", false), false);
  assert.equal(isFeatureEnabledInFrame("cardIcon", true), true);
});

test("a login submit drops controls that became checkout card fields since page load", () => {
  const { parseHtml } = require("./miniDom.js");
  const formDetection = require("../shared/form-detection.js");
  const { submittedLoginValues } = require("../content.js");
  const doc = parseHtml(`<form method="post"><label>Card number<input type="text" id="number" disabled></label>
    <label>Month<input type="text" id="month"></label><label>Year<input type="text" id="year"></label>
    <input type="password" id="password"></form>`);
  for (const input of doc.querySelectorAll("input")) input.offsetParent = input.parentElement;
  const el = (id) => doc.getElementById(id);
  // At page load there is no checkout, so a Month or Year box is the login's username.
  const loginForm = formDetection.findLoginForm(doc);
  assert.ok(["month", "year"].includes(loginForm.usernameInput.id));
  loginForm.usernameInput.value = "08";
  el("password").value = "pw";
  const live = () => submittedLoginValues(loginForm, formDetection.checkoutCardNodes(doc));
  assert.deepEqual(live(), { username: "08", password: "pw" });
  // The card number mounts: Month and Year are the card's expiry now, never a saved username.
  el("number").removeAttribute("disabled");
  assert.deepEqual(live(), { username: "", password: "pw" });

  // A username input the page reuses as the card number, or moves out of the form, is dropped too.
  const reuse = parseHtml(`<form><label>Email<input type="email" id="email"></label><input type="password" id="password"></form>
    <form id="other"></form>`);
  for (const input of reuse.querySelectorAll("input")) input.offsetParent = input.parentElement;
  const reused = formDetection.findLoginForm(reuse);
  assert.equal(reused.usernameInput.id, "email");
  reused.usernameInput.value = "4242424242424242";
  reused.passwordInput.value = "pw";
  reused.usernameInput.setAttribute("type", "text");
  reused.usernameInput.setAttribute("autocomplete", "cc-number");
  assert.deepEqual(submittedLoginValues(reused, formDetection.checkoutCardNodes(reuse)), { username: "", password: "pw" });
  reused.usernameInput.removeAttribute("autocomplete");
  reused.usernameInput.setAttribute("form", "other");
  assert.deepEqual(submittedLoginValues(reused, formDetection.checkoutCardNodes(reuse)), { username: "", password: "pw" });
  // A password field that left the form gives no login at all.
  reused.passwordInput.remove();
  assert.equal(submittedLoginValues(reused, new Set()), null);
});

test("each sweep releases icons whose field changed role and drops the menu anchored on one", () => {
  const { staleIconInputs } = require("../content.js");
  const login = { id: "login" }, number = { id: "number" }, old = { id: "old" }, other = { id: "other" };
  const attached = new Map([[login, { kind: "username" }], [old, { kind: "card" }], [other, { kind: "password" }]]);
  // `login` is the card number now, `old` is not a card number any more, `other` is unchanged.
  const cardInputs = new Set([login, number]);
  const cardNodes = new Set([login, number]);
  assert.deepEqual(staleIconInputs(attached, cardInputs, cardNodes, null), { release: [login, old], closePanel: false });
  assert.equal(staleIconInputs(attached, cardInputs, cardNodes, login).closePanel, true);
  assert.equal(staleIconInputs(attached, cardInputs, cardNodes, old).closePanel, true);
  assert.equal(staleIconInputs(attached, cardInputs, cardNodes, other).closePanel, false);
  // Cards off: a card field keeps no login icon and no card icon either.
  assert.deepEqual(staleIconInputs(attached, new Set(), cardNodes, null).release, [login, old]);
  assert.deepEqual(staleIconInputs(new Map([[number, { kind: "card" }]]), cardInputs, cardNodes, null).release, []);
});

test("a login submit drops a retained control that names itself a card field even when it is not fillable", () => {
  const { parseHtml } = require("./miniDom.js");
  const formDetection = require("../shared/form-detection.js");
  const { submittedLoginValues } = require("../content.js");
  const doc = parseHtml(`<form><label>Login<input type="text" id="user"></label><input type="password" id="password"></form>`);
  for (const input of doc.querySelectorAll("input")) input.offsetParent = input.parentElement;
  const loginForm = formDetection.findLoginForm(doc);
  const user = doc.getElementById("user");
  const password = doc.getElementById("password");
  assert.equal(loginForm.usernameInput, user);
  user.value = "4242424242424242";
  password.value = "123";
  const live = () => submittedLoginValues(loginForm, formDetection.checkoutCardNodes(doc));
  assert.deepEqual(live(), { username: "4242424242424242", password: "123" });
  // The page makes the retained username a disabled card number: no checkout group holds it,
  // but it is still a card field and never a saved username.
  user.setAttribute("autocomplete", "cc-number");
  user.setAttribute("disabled", "");
  assert.equal(formDetection.checkoutCardNodes(doc).has(user), true);
  assert.deepEqual(live(), { username: "", password: "123" });
  // The retained password becomes the CVC (still type=password): no login at all.
  password.setAttribute("autocomplete", "cc-csc");
  assert.equal(live(), null);
});

test("an icon whose field changed role through attributes alone no longer fits it", () => {
  const { parseHtml } = require("./miniDom.js");
  const cardForm = require("../shared/card-form.js");
  const { iconKindFits } = require("../content.js");
  const doc = parseHtml(`<form><label>Email<input type="email" id="email"></label>
    <label>Name<input type="text" id="name"></label><input type="password" id="password"></form>`);
  for (const input of doc.querySelectorAll("input")) input.offsetParent = input.parentElement;
  const sets = (cardsOn) => {
    const { cardNodes, groups } = cardForm.inspect(doc);
    const cardInputs = new Set();
    if (cardsOn) {
      for (const group of groups) {
        const number = cardForm.numberTarget(group);
        if (number) cardInputs.add(number);
      }
    }
    return [cardInputs, cardNodes];
  };
  const name = doc.getElementById("name");
  assert.equal(iconKindFits("identity", name, ...sets(true)), true);
  assert.equal(iconKindFits("card", name, ...sets(true)), false);
  // Only attributes change (no node is added or removed): the field is the card number now.
  name.setAttribute("autocomplete", "cc-number");
  assert.equal(iconKindFits("identity", name, ...sets(true)), false);
  assert.equal(iconKindFits("card", name, ...sets(true)), true);
  assert.equal(iconKindFits("card", name, ...sets(false)), false);
  assert.equal(iconKindFits("password", doc.getElementById("password"), ...sets(true)), true);
  // And back: the card icon no longer fits once the page drops the role again.
  name.removeAttribute("autocomplete");
  assert.equal(iconKindFits("card", name, ...sets(true)), false);
});

test("login, password and code writes skip a target that became a card field after the menu opened", () => {
  const { parseHtml } = require("./miniDom.js");
  const { isLiveCardField, checkoutCardNodes } = require("../shared/form-detection.js");
  const { iconKindFits } = require("../content.js");
  const doc = parseHtml(`<form><label>Card number<input type="text" id="number" disabled></label>
    <label>Month<input type="text" id="month"></label><label>Year<input type="text" id="year"></label>
    <label>Login<input type="text" id="user"></label><input type="password" id="password">
    <label>Code<input type="text" id="otp" autocomplete="one-time-code"></label></form>`);
  for (const input of doc.querySelectorAll("input")) input.offsetParent = input.parentElement;
  const el = (id) => doc.getElementById(id);
  const targets = [el("month"), el("password"), el("otp")];
  const cardTargets = () => targets.filter((input) => isLiveCardField(input));
  // The menu was opened (or the fill asked for) while nothing here was a card field.
  assert.deepEqual(cardTargets(), []);
  // Then the card number mounts: Month is the card's expiry now and takes no username.
  el("number").removeAttribute("disabled");
  assert.deepEqual(cardTargets(), [el("month")]);
  // A password field the page turns into a masked CVC, and a code field turned into the CVC.
  el("password").setAttribute("autocomplete", "cc-csc");
  el("otp").setAttribute("autocomplete", "cc-csc");
  assert.deepEqual(cardTargets(), targets);
  assert.equal(isLiveCardField(el("user")), false);
  // A login icon on the now-masked CVC no longer fits, even though it is no checkout fill target.
  assert.equal(iconKindFits("password", el("password"), new Set(), checkoutCardNodes(doc)), false);
});

test("a popup username write cannot arm a code or fill the newly classified card fields", () => {
  const { readFileSync } = require("node:fs");
  const { createContext, runInContext } = require("node:vm");
  const { parseHtml } = require("./miniDom.js");
  const document = parseHtml(`<form><input type="email" autocomplete="username" id="user">
    <input type="password" id="password"><input autocomplete="one-time-code" id="otp"></form>`);
  const user = document.getElementById("user");
  const password = document.getElementById("password");
  const otp = document.getElementById("otp");
  for (const input of [user, password, otp]) input.offsetParent = input.parentElement;
  user.addEventListener("input", () => {
    password.setAttribute("autocomplete", "cc-csc");
    otp.setAttribute("autocomplete", "cc-exp");
  });

  const url = "https://example.test/checkout";
  let onMessage;
  const context = createContext({
    document,
    window: { addEventListener() {}, requestAnimationFrame() {} },
    location: new URL(url),
    URL,
    MutationObserver: class { observe() {} },
    chrome: {
      runtime: { id: "test", sendMessage() {}, onMessage: { addListener: (fn) => { onMessage = fn; } } },
      storage: { local: { get() {} } },
    },
  });
  const scripts = require("../manifest.json").content_scripts.find(({ js }) => js.includes("content.js")).js;
  for (const script of scripts) {
    const path = require.resolve("../" + script);
    runInContext(readFileSync(path, "utf8"), context, { filename: path });
  }
  let reply;
  onMessage({ type: "applyFill", url, username: "test-user", password: "test-password", totp: "123456" },
    { id: "test" }, (value) => { reply = value; });

  assert.equal(reply?.passwordWritten, false);
  assert.equal(user.value, "test-user");
  assert.deepEqual([password.value, otp.value], ["", ""]);
});

function hostedPort(sender) {
  let receive, onDisconnect, reply;
  const port = {
    sender, name: 'hostedCardPopup', disconnected: false,
    onMessage: { addListener(fn) { receive = fn; } },
    onDisconnect: { addListener(fn) { onDisconnect = fn; } },
    disconnect() { this.disconnected = true; onDisconnect?.(); },
    postMessage(response) { reply(response); },
  };
  connect(port);
  return { port, send: message => new Promise(resolve => { reply = resolve; receive(message); }) };
}

test('hosted card approval accepts only the live toolbar popup channel', () => {
  for (const from of [
    page('https://checkout.test'),
    { id: 'foreign', url: extensionUrl('popup.html') },
    { id: 'test', url: extensionUrl('app/app.html') },
    { id: 'test', url: extensionUrl('popup.html'), tab: { id: 7 } },
  ]) assert.equal(hostedPort(from).port.disconnected, true);
  assert.equal(hostedPort({ id: 'test', url: extensionUrl('popup.html') }).port.disconnected, false);
});

for (const [label, fresh, result] of [
  ['same incarnation', { type: 'cardList', cards: [{ id: ID, last4: '1111' }] }, 'hostedCardFilled'],
  ['new incarnation', { type: 'cardList', cards: [{ id: ID.replace('binding', 'relocked'), last4: '1111' }] }, 'error'],
  ['locked vault', { type: 'locked' }, 'error'],
  ['unpaired browser', { type: 'pairingRequired' }, 'error'],
]) test(`hosted fill reauthorizes the exact card id after native resolution: ${label}`, async () => {
  const routed = [];
  const top = { frameId: 0, documentId: 'top', url: 'https://checkout.test', documentLifecycle: 'active', frameType: 'outermost_frame' };
  const frame = {
    frameId: 4, documentId: 'frame', url: 'https://processor.test', documentLifecycle: 'active',
    frameType: 'sub_frame', parentFrameId: 0, parentDocumentId: 'top',
  };
  chrome.tabs = {
    get: async () => ({ id: 7, windowId: 1, active: true, url: top.url }),
    query: async () => [],
    sendMessage: async (tabId, message, target) => {
      routed.push([tabId, message.type, target, message.values]);
      if (message.type === 'hostedCardProbe') return { kinds: ['number'] };
      if (message.type === 'hostedCardCheck') return { ready: true };
      if (message.type === 'hostedCardWrite') return { written: 1 };
      return {};
    },
  };
  chrome.webNavigation = { getAllFrames: async () => [top, frame] };
  replies = [
    { type: 'cardList', cards: [{ id: ID, last4: '1111' }] },
    { type: 'card', card: { id: ID, number: '4111111111111111', cvv: '123' } },
    fresh,
  ];
  const popup = hostedPort({ id: 'test', url: extensionUrl('popup.html') });
  const approval = await popup.send({ type: 'prepareHostedCard', tabId: 7 });
  const response = await popup.send({ type: 'fillHostedCard', token: approval.token, groupId: approval.groups[0].id, id: ID });
  assert.equal(response.type, result);
  assert.deepEqual(nativeCalls.map(message => [message.type, message.url]), [
    ['listCards', top.url], ['fillCard', top.url], ['listCards', top.url],
  ]);
  assert.deepEqual(routed.filter(([, type]) => type === 'hostedCardWrite'), result === 'error' ? [] : [
    [7, 'hostedCardWrite', { frameId: 4, documentId: 'frame' }, { number: '4111111111111111' }],
  ]);
  popup.port.disconnect();
});
