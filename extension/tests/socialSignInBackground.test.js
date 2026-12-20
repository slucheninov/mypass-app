// Worker routing, exact-host observations in the browser profile, and the setting mirror.
const assert = require("node:assert/strict");
const { afterEach, beforeEach, test } = require("node:test");

const extensionUrl = (file) => `chrome-extension://test/${file}`;
const popup = { id: "test", url: extensionUrl("popup.html") };
const page = (url, extra = {}) => ({
  id: "test", url, origin: new URL(url).origin, tab: { id: 7, windowId: 1 },
  frameId: 0, documentId: "doc", documentLifecycle: "active", ...extra,
});
let nativeCalls, local, session, replies;
global.chrome = { runtime: { id: "test", getURL: extensionUrl, onMessage: { addListener() {} } } };

const background = require("../background.js");
const {
  handleRuntimeMessage, flushSocialSignInQueue, resetActionIconStateForTests,
  resetSocialSignInStateForTests,
  SOCIAL_SIGN_IN_PENDING_KEY, SOCIAL_SIGN_IN_ENABLED_KEY,
} = background;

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

function failStorageOnce(storage, method, key) {
  const original = storage[method];
  storage[method] = (argument, callback) => {
    const matches = method === "set" ? Object.hasOwn(argument, key) : [].concat(argument).includes(key);
    if (!matches) return original(argument, callback);
    storage[method] = original;
    chrome.runtime.lastError = { message: "Storage operation failed" };
    try {
      callback();
    } finally {
      delete chrome.runtime.lastError;
    }
  };
}

beforeEach(() => {
  nativeCalls = [];
  local = { pairingSecret: "proof" };
  session = {};
  replies = [];
  chrome.runtime.sendNativeMessage = (_, message, callback) => {
    nativeCalls.push(message);
    const reply = replies.length ? replies.shift() : { type: "socialSignIn", enabled: true };
    if (typeof reply === "function") reply(callback);
    else callback(reply);
  };
  chrome.action = { setIcon: async () => {} };
  chrome.storage = { local: area(local), session: area(session) };
  resetActionIconStateForTests();
  resetSocialSignInStateForTests();
});

afterEach(resetSocialSignInStateForTests);

function request(message, sender) {
  return new Promise((resolve) => {
    if (!handleRuntimeMessage(message, sender, resolve)) resolve("refused");
  });
}

const unconfirmedKey = "socialSignInUnconfirmed";
const neverAskKey = "socialSignInNeverAsk";
const shop = "shop.example";
const sender = page("https://shop.example/login?next=/cart");
const enabled = { type: "socialSignIn", enabled: true };
const confirmed = (provider, host = shop) => ({ ...enabled, provider, host });
const click = (provider = "google", from = sender) => request({
  type: "recordSocialSignIn", pageUrl: "https://different.example/pretend", provider, source: "click",
}, from);
const lookup = (from = sender, url = "https://different.example/pretend") =>
  request({ type: "getSocialSignIn", url }, from);
const observation = (provider) => {
  const now = Date.now() - 1000;
  return { provider, firstSeen: now, lastSeen: now };
};

for (const provider of ["passkey", "password"]) {
  test(`a newer ${provider} use drops only older observations on its recorded host`, async () => {
    const sibling = "accounts.shop.example";
    const current = observation("google");
    const newerUse = new Date(current.lastSeen + 1).toISOString();
    local[unconfirmedKey] = { [shop]: current, [sibling]: current };
    replies = [{ ...confirmed(provider), lastUsed: newerUse }];
    assert.deepEqual(await lookup(), confirmed(provider));
    assert.deepEqual(local[unconfirmedKey], { [sibling]: current });

    for (const [host, when] of [[sibling, newerUse], [shop, new Date(current.lastSeen).toISOString()]]) {
      local[unconfirmedKey][shop] = current;
      replies = [{ ...confirmed(provider, host), lastUsed: when }];
      assert.deepEqual((await lookup()).unconfirmed, { ...current, host: shop });
      assert.deepEqual(local[unconfirmedKey][shop], current);
    }
  });
}

// The payment card store keeps the observed vault state in session storage; nothing else may be there.
function socialSession() {
  const { paymentCardLockState: _lockState, ...rest } = session;
  return rest;
}

test("an exact-host confirmed provider click refreshes the vault and drops a different pending provider", async () => {
  local[unconfirmedKey] = { [shop]: observation("apple"), "accounts.shop.example": observation("google") };
  replies = [confirmed("google"), confirmed("google")];
  assert.deepEqual(await click(), confirmed("google"));
  assert.deepEqual(nativeCalls, [
    { type: "getSocialSignIn", url: sender.url, pairing: "proof" },
    { type: "recordSocialSignIn", pageUrl: sender.url, provider: "google", source: "click", pairing: "proof" },
  ]);
  assert.equal(local[unconfirmedKey][shop], undefined);
  assert.equal(local[unconfirmedKey]["accounts.shop.example"].provider, "google");
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);
});

for (const [name, reply] of [
  ["no method", enabled],
  ["a sibling method", confirmed("google", "accounts.shop.example")],
  ["an app-picked method", { ...enabled, provider: "google" }],
  ["a different provider", confirmed("apple")],
  ["a locked vault", { type: "locked" }],
  ["an unreachable vault", { type: "error", code: "connection_unavailable" }],
]) {
  test(`a click with ${name} stays in the browser profile`, async () => {
    replies = [reply];
    await click();
    assert.deepEqual(nativeCalls, [{ type: "getSocialSignIn", url: sender.url, pairing: "proof" }]);
    assert.deepEqual(Object.keys(local[unconfirmedKey]), [shop]);
    const { firstSeen, lastSeen } = local[unconfirmedKey][shop];
    assert.ok(Number.isFinite(firstSeen));
    assert.deepEqual(local[unconfirmedKey][shop], { provider: "google", firstSeen, lastSeen: firstSeen });
    assert.deepEqual(socialSession(), {});
  });
}

test("a failed observation write returns an error and a later click can retry", async () => {
  const set = chrome.storage.local.set;
  let errorRead = false;
  chrome.storage.local.set = (values, callback) => {
    if (!Object.hasOwn(values, unconfirmedKey)) return set(values, callback);
    chrome.storage.local.set = set;
    Object.defineProperty(chrome.runtime, "lastError", {
      configurable: true,
      get() {
        errorRead = true;
        return { message: "Storage write failed" };
      },
    });
    try {
      callback();
    } finally {
      delete chrome.runtime.lastError;
    }
  };

  assert.deepEqual(await click(), { type: "error" });
  assert.ok(errorRead);
  assert.equal(Object.hasOwn(local, unconfirmedKey), false);
  assert.deepEqual(await click(), enabled);
  assert.equal(local[unconfirmedKey][shop].provider, "google");
});

test("a failed profile read cannot replace observations from other hosts", async () => {
  const other = observation("apple");
  local[unconfirmedKey] = { "other.example": other };
  failStorageOnce(chrome.storage.local, "get", unconfirmedKey);
  assert.deepEqual(await click(), { type: "error" });
  assert.deepEqual(local[unconfirmedKey], { "other.example": other });
  assert.deepEqual(await click(), enabled);
  assert.deepEqual(local[unconfirmedKey]["other.example"], other);
  assert.equal(local[unconfirmedKey][shop].provider, "google");
});

test("never-ask blocks a new observation on that exact host", async () => {
  local[neverAskKey] = [shop];
  await click();
  const sibling = page("https://www.shop.example/login");
  await click("google", sibling);
  assert.deepEqual(nativeCalls.map((m) => m.type), ["getSocialSignIn", "getSocialSignIn"]);
  assert.deepEqual(Object.keys(local[unconfirmedKey]), ["www.shop.example"]);
  assert.deepEqual(local[neverAskKey], [shop]);
});

test("reading never-ask ignores and drops invalid hosts", async () => {
  local[neverAskKey] = [null, 42, "SHOP.EXAMPLE", "shop.example/login", "other.example"];
  await click();
  assert.equal(local[unconfirmedKey][shop].provider, "google");
  assert.deepEqual(local[neverAskKey], ["other.example"]);
});

test("reading never-ask keeps the newest 500 distinct hosts", async () => {
  const hosts = Array.from({ length: 501 }, (_, i) => `site-${i}.example`);
  const newest = hosts[0];
  local[neverAskKey] = [...hosts, newest];
  await click("google", page(`https://${hosts[1]}/login`));
  assert.equal(local[unconfirmedKey][hosts[1]].provider, "google");
  assert.deepEqual(local[neverAskKey], [...hosts.slice(2), newest]);
});

test("frame signals only forward a native frame request and scope its reply", async () => {
  for (const [source, reply] of [
    [undefined, confirmed("google", "accounts.shop.example")],
    ["frame", { ...enabled, provider: "apple" }],
    ["script", { type: "locked" }],
    [1, confirmed("google")],
  ]) {
    replies = [reply];
    const result = await request({ type: "recordSocialSignIn", provider: "google", source }, sender);
    const expected = source === undefined || source === "frame" ? enabled : reply;
    assert.deepEqual(result, expected);
  }
  assert.deepEqual(nativeCalls.map(({ type, pageUrl, source }) => ({ type, pageUrl, source })),
    Array.from({ length: 4 }, () => ({ type: "recordSocialSignIn", pageUrl: sender.url, source: "frame" })));
  assert.equal(Object.hasOwn(local, unconfirmedKey), false);
  assert.deepEqual(session, {});
});

test("a click refresh reply is also scoped to the sender's host", async () => {
  for (const reply of [confirmed("apple", "accounts.shop.example"), { ...enabled, provider: "apple" }]) {
    replies = [confirmed("google"), reply];
    assert.deepEqual(await click(), enabled);
  }
  assert.equal(Object.hasOwn(local, unconfirmedKey), false);
});

test("records from the wrong place never reach the app", async () => {
  const good = { type: "recordSocialSignIn", pageUrl: "https://shop.example/", provider: "google" };
  assert.equal(await request(good, popup), "refused", "the popup never records");
  assert.equal(await request(good, { ...page("https://shop.example/"), url: extensionUrl("app/app.html") }), "refused");
  for (const [message, sender] of [
    [good, page("https://shop.example/", { frameId: 3 })],
    [good, page("http://shop.example/")],
    [{ ...good, provider: "mastodon" }, page("https://shop.example/")],
  ]) assert.deepEqual(await request(message, sender), { type: "error", message: "invalid_request" });
  assert.deepEqual(nativeCalls, []);
});

test("legacy queued clicks are retired without replay across a vault transition", async () => {
  const kept = observation("github");
  local[unconfirmedKey] = { [shop]: kept };
  session[SOCIAL_SIGN_IN_PENDING_KEY] = {
    "1|https://shop.example": { pageUrl: sender.url, provider: "apple", at: Date.now(), source: "click" },
  };

  replies = [{ type: "locked" }];
  assert.deepEqual(await lookup(), { type: "locked" });
  replies = [{ type: "unlocked" }];
  await request({ type: "unlockWithPassword", password: "x" }, popup);
  await flushSocialSignInQueue();
  replies = [{ type: "locked" }];
  await lookup();
  assert.deepEqual(nativeCalls.map((m) => m.type), ["getSocialSignIn", "unlockWithPassword", "getSocialSignIn"]);
  assert.equal(Object.hasOwn(session, SOCIAL_SIGN_IN_PENDING_KEY), false);
  assert.deepEqual(local[unconfirmedKey], { [shop]: kept });
});

test("enabled lookups reconcile equal exact-host observations and expose only the requested host", async () => {
  const kept = observation("google");
  const sibling = observation("apple");
  local[unconfirmedKey] = { [shop]: kept, "accounts.shop.example": sibling };
  for (const method of [confirmed("google", "accounts.shop.example"), confirmed("apple")]) {
    replies = [method];
    const reply = await lookup();
    assert.deepEqual(reply.unconfirmed, { ...kept, host: shop });
    assert.deepEqual(local[unconfirmedKey], { [shop]: kept, "accounts.shop.example": sibling });
  }
  assert.equal(nativeCalls[0].url, sender.url, "the supplied page URL is ignored");

  replies = [confirmed("google", "accounts.shop.example")];
  assert.deepEqual(await lookup(popup, sender.url), {
    ...confirmed("google", "accounts.shop.example"), unconfirmed: { ...kept, host: shop },
  });
  replies = [confirmed("google")];
  assert.deepEqual(await lookup(), confirmed("google"));
  assert.deepEqual(local[unconfirmedKey], { "accounts.shop.example": sibling });
});

test("lookups come from the page or the popup and mirror the setting", async () => {
  replies = [{ type: "socialSignIn", enabled: false }];
  const sender = page("https://shop.example/");
  assert.deepEqual(await request({ type: "getSocialSignIn", url: sender.url }, sender), { type: "socialSignIn", enabled: false });
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);

  replies = [{ type: "socialSignIn", enabled: true, provider: "google" }];
  const reply = await request({ type: "getSocialSignIn", url: "https://shop.example/" }, popup);
  assert.equal(reply.provider, "google");
  assert.deepEqual(nativeCalls.map((m) => m.url), ["https://shop.example/", "https://shop.example/"]);

  assert.deepEqual(await request({ type: "getSocialSignIn", url: "http://shop.example/" }, popup),
    { type: "error", message: "invalid_request" });
  assert.equal(await request({ type: "getSocialSignIn", url: "https://shop.example/" }, { id: "other", url: "https://x" }), "refused");
  assert.equal(nativeCalls.length, 2);
});

test("a page learns only a method recorded on its own exact host", async () => {
  const sender = page("https://www.shop.example/login");
  replies = [{ type: "socialSignIn", enabled: true, provider: "google", host: "www.shop.example", lastUsed: "2026-11-22T10:00:00Z" }];
  assert.deepEqual(await request({ type: "getSocialSignIn", url: sender.url }, sender),
    { type: "socialSignIn", enabled: true, provider: "google", host: "www.shop.example" });

  // Recorded on a sibling host under the same registrable domain: the page sees no method.
  replies = [{ type: "socialSignIn", enabled: true, provider: "google", host: "accounts.shop.example" }];
  assert.deepEqual(await request({ type: "getSocialSignIn", url: sender.url }, sender), { type: "socialSignIn", enabled: true });

  // Picked in the app (no host): the page sees no method either.
  replies = [{ type: "socialSignIn", enabled: true, provider: "apple" }];
  assert.deepEqual(await request({ type: "getSocialSignIn", url: sender.url }, sender), { type: "socialSignIn", enabled: true });

  // The popup is not the page: it still shows the method recorded elsewhere.
  replies = [{ type: "socialSignIn", enabled: true, provider: "google", host: "accounts.shop.example" }];
  const reply = await request({ type: "getSocialSignIn", url: sender.url }, popup);
  assert.equal(reply.provider, "google");
});

test("credential hint scope comes from the sender", async () => {
  const topUrl = "https://shop.example.com/login?next=/cart";
  const childUrl = "https://accounts.example.com/form?embedded=1";
  const siblingUrl = "https://accounts.example.com/login";
  const get = (url, sender) => request({ type: "getCredentials", url, forPopup: true }, sender);
  // Model the bridge's exact-host result from the request the worker actually sends.
  chrome.runtime.sendNativeMessage = (_, message, callback) => {
    nativeCalls.push(message);
    const provider = message.forPopup || (message.url && new URL(message.url).hostname === "accounts.example.com")
      ? { signInProvider: "google" } : {};
    callback({ type: "credentialList", credentials: [{ id: "sibling", ...provider }] });
  };

  const top = page(topUrl);
  const topReply = await get("https://shop.example.com/", top);
  assert.deepEqual(topReply.credentials, [{ id: "sibling" }]);
  assert.deepEqual(nativeCalls.at(-1), { type: "getCredentials", url: topUrl, pairing: "proof" });

  const child = page(childUrl, { frameId: 3, documentId: "child", tab: { id: 7, url: topUrl } });
  const childReply = await get(siblingUrl, child);
  assert.deepEqual(childReply.credentials, [{ id: "sibling", signInProvider: "google" }]);
  assert.deepEqual(nativeCalls.at(-1), { type: "getCredentials", url: childUrl, pairing: "proof" });

  const beforeMismatch = nativeCalls.length;
  assert.deepEqual(await get(siblingUrl, top), { type: "error", message: "invalid_request" });
  assert.deepEqual(await get(topUrl, child), { type: "error", message: "invalid_request" });
  assert.equal(nativeCalls.length, beforeMismatch);

  await request({ type: "getCredentials", url: topUrl }, popup);
  assert.deepEqual(nativeCalls.at(-1), { type: "getCredentials", url: topUrl, forPopup: true, pairing: "proof" });

  for (const sender of [
    { ...popup, tab: { id: 8 } },
    { ...popup, url: extensionUrl("popup.html?other=1") },
    { ...popup, id: "other" },
    { id: popup.id },
  ]) {
    await get(topUrl, sender);
    assert.deepEqual(nativeCalls.at(-1), { type: "getCredentials", url: topUrl, pairing: "proof" });
  }

  for (const message of [
    { type: "getFavorites" },
    { type: "listEntries", category: "logins" },
    { type: "searchEntries", query: "account" },
  ]) {
    await request(message, popup);
    assert.deepEqual(nativeCalls.at(-1), { ...message, forPopup: true, pairing: "proof" });
    const beforePage = nativeCalls.length;
    assert.equal(await request({ ...message, forPopup: true }, top), "refused");
    assert.equal(nativeCalls.length, beforePage);
  }
});

test("HTTP credential requests preserve empty matching", async () => {
  const httpUrl = "http://shop.example.com/form";
  const empty = { type: "credentialList", credentials: [] };
  replies = [empty];
  assert.deepEqual(await request({ type: "getCredentials", url: httpUrl }, page(httpUrl)), empty);
  assert.deepEqual(nativeCalls, [{ type: "getCredentials", url: httpUrl, pairing: "proof" }]);
  assert.deepEqual(await request({ type: "getCredentials", url: httpUrl }, page("https://shop.example.com/form")), empty);
  assert.equal(nativeCalls.length, 1);
});

// ---- profile storage serialization and click races ------------------------------------------
// Storage whose callbacks land on a later turn, like chrome.storage: an unserialized
// read-modify-write would lose records here.
function asyncArea(store) {
  const later = (fn) => setTimeout(fn, 0);
  return {
    get: (keys, callback) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const snapshot = structuredClone(Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]])));
      later(() => callback(snapshot));
    },
    set: (value, callback) => later(() => { Object.assign(store, structuredClone(value)); callback && callback(); }),
    remove: (keys, callback) => later(() => { for (const k of [].concat(keys)) delete store[k]; callback && callback(); }),
  };
}

test("concurrent clicks while locked retain every host", async () => {
  chrome.storage.local = asyncArea(local);
  replies = Array.from({ length: 6 }, () => ({ type: "locked" }));
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map((tab) =>
    click("github", page(`https://site${tab}.example/login`, { tab: { id: tab } }))));
  assert.deepEqual(results, Array.from({ length: 6 }, () => ({ type: "locked" })));
  assert.deepEqual(Object.keys(local[unconfirmedKey]).sort(),
    [1, 2, 3, 4, 5, 6].map((tab) => `site${tab}.example`));
  assert.deepEqual(socialSession(), {});
});

function deferNative(type) {
  let receive;
  const received = new Promise((resolve) => { receive = resolve; });
  const send = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message, callback) => {
    if (message.type !== type) return send(host, message, callback);
    chrome.runtime.sendNativeMessage = send;
    nativeCalls.push(message);
    receive(callback);
  };
  return received;
}

test("a successful refresh preserves an observation written while the refresh was in flight", async () => {
  local[unconfirmedKey] = { [shop]: observation("apple") };
  replies = [confirmed("google")];
  const received = deferNative("recordSocialSignIn");
  const refreshing = click();
  const reply = await Promise.race([received, refreshing]);
  assert.equal(typeof reply, "function", "click reaches the native refresh");
  replies = [confirmed("google")];
  await click("x");
  const newer = structuredClone(local[unconfirmedKey][shop]);
  assert.equal(newer.provider, "x");
  reply(confirmed("google"));
  await refreshing;
  assert.deepEqual(local[unconfirmedKey][shop], newer);
});

test("a delayed lookup cannot delete a new observation matching its old confirmed method", async () => {
  const current = observation("google");
  local[unconfirmedKey] = { [shop]: current };
  const received = deferNative("getSocialSignIn");
  const lookingUp = lookup();
  const reply = await received;

  replies = [confirmed("google"), confirmed("google")];
  assert.deepEqual(await act("confirm", current), confirmed("google"));
  await click("x");
  const newer = structuredClone(local[unconfirmedKey][shop]);

  reply(confirmed("x"));
  assert.deepEqual((await lookingUp).unconfirmed, { ...newer, host: shop });
  assert.deepEqual(local[unconfirmedKey][shop], newer);
});

test("a late click cannot recreate records after disabling", async () => {
  local[SOCIAL_SIGN_IN_ENABLED_KEY] = true;
  local[unconfirmedKey] = { [shop]: observation("apple") };
  local[neverAskKey] = ["another.example"];
  const received = deferNative("getSocialSignIn");
  const clicking = click();
  const reply = await Promise.race([received, clicking]);
  assert.equal(typeof reply, "function", "click reaches the native lookup");
  const receivedMatch = deferNative("getSocialSignIn");
  const matchingClick = click("google", page("https://match.example/"));
  const replyMatch = await Promise.race([receivedMatch, matchingClick]);
  assert.equal(typeof replyMatch, "function", "the second click reaches its lookup");

  replies = [{ type: "passkeyProxyStatus", unlocked: true, paired: true, attachAllowed: true,
    enabled: true, rememberSocialSignIn: false }, { type: "ok" }];
  await request({ type: "getPasskeyProxyStatus" }, popup);
  assert.equal(Object.hasOwn(local, unconfirmedKey), false);
  reply(enabled);
  replyMatch(confirmed("google", "match.example"));
  await Promise.all([clicking, matchingClick]);

  assert.equal(Object.hasOwn(local, unconfirmedKey), false);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);
  assert.deepEqual(local[neverAskKey], ["another.example"]);
  assert.deepEqual(nativeCalls.map((m) => m.type),
    ["getSocialSignIn", "getSocialSignIn", "getPasskeyProxyStatus", "reportBrowserDiagnostics"]);
});

test("a delayed off reply cannot turn a page off after a newer enabled lookup", async () => {
  const received = deferNative("getSocialSignIn");
  const olderLookup = lookup();
  const reply = await received;
  replies = [confirmed("google")];
  assert.deepEqual(await lookup(popup, sender.url), confirmed("google"));

  reply({ type: "socialSignIn", enabled: false });
  assert.deepEqual(await olderLookup, { type: "error" });
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);
});

test("after a worker restart, a persisted off setting prevents observation on a locked reply", async () => {
  local[SOCIAL_SIGN_IN_ENABLED_KEY] = false;
  local[unconfirmedKey] = { [shop]: observation("apple") };
  replies = [{ type: "locked" }];
  assert.deepEqual(await click(), { type: "socialSignIn", enabled: false });
  assert.deepEqual(nativeCalls.map((m) => m.type), ["getSocialSignIn"]);
  assert.equal(Object.hasOwn(local, unconfirmedKey), false);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);
});

test("queue actions per lock change", () => {
  const { queueActionForLockChange } = require("../shared/social-sign-in.js");
  assert.equal(queueActionForLockChange(null, "unlocked"), "flush");
  assert.equal(queueActionForLockChange("locked", "unlocked"), "flush");
  assert.equal(queueActionForLockChange("unlocked", "unlocked"), "keep");
  assert.equal(queueActionForLockChange(null, "locked"), "keep");
  assert.equal(queueActionForLockChange("locked", "locked"), "keep");
  assert.equal(queueActionForLockChange("unlocked", "locked"), "clear");
});

// ---- the "Remember social sign-in" mirror: any reply, the status poll, the once-a-minute recheck --
test("the status poll a popup open triggers mirrors the setting", async () => {
  // Each poll is the status, then the diagnostics report ({type: "ok"}).
  let writes = 0;
  const set = chrome.storage.local.set;
  chrome.storage.local.set = (value, callback) => { writes += 1; set(value, callback); };
  replies = [{ type: "passkeyProxyStatus", unlocked: true, paired: true, attachAllowed: true, enabled: true, rememberSocialSignIn: false }, { type: "ok" }];
  await request({ type: "getPasskeyProxyStatus" }, popup);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);
  const after = writes;
  // The same value again is not written again (onChanged fires once per change).
  replies = [{ type: "passkeyProxyStatus", unlocked: true, paired: true, attachAllowed: true, enabled: true, rememberSocialSignIn: false }, { type: "ok" }];
  await request({ type: "getPasskeyProxyStatus" }, popup);
  assert.equal(writes, after);
  // Turned on in the app: the next poll flips the mirror.
  replies = [{ type: "passkeyProxyStatus", unlocked: true, paired: true, attachAllowed: true, enabled: true, rememberSocialSignIn: true }, { type: "ok" }];
  await request({ type: "getPasskeyProxyStatus" }, popup);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);
});

test("locked status preserves the last known social-sign-in setting", async () => {
  replies = [{ type: "passkeyProxyStatus", unlocked: true, paired: true, attachAllowed: true, enabled: true, rememberSocialSignIn: true }, { type: "ok" }];
  await request({ type: "getPasskeyProxyStatus" }, popup);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);

  replies = [{ type: "passkeyProxyStatus", unlocked: false, paired: true, attachAllowed: false, enabled: true }, { type: "ok" }];
  const status = await request({ type: "getPasskeyProxyStatus" }, popup);
  assert.equal(Object.hasOwn(status, "rememberSocialSignIn"), false);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);
});

test("while off, page lookups are answered locally for at most a minute", async () => {
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const sender = page("https://shop.example/login");
    replies = [{ type: "socialSignIn", enabled: false }];
    await request({ type: "getSocialSignIn", url: sender.url }, sender);
    assert.equal(nativeCalls.length, 1);
    assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);

    clock += 30 * 1000;
    assert.deepEqual(await request({ type: "getSocialSignIn", url: sender.url }, sender), { type: "socialSignIn", enabled: false });
    assert.equal(nativeCalls.length, 1, "answered from the mirror");

    // The popup always asks the app.
    replies = [{ type: "socialSignIn", enabled: false }];
    await request({ type: "getSocialSignIn", url: sender.url }, popup);
    assert.equal(nativeCalls.length, 2);

    // A minute after the app last said "off", the next page load asks again; it is on now.
    clock += 61 * 1000;
    replies = [{ type: "socialSignIn", enabled: true, provider: "google", host: "shop.example" }];
    const reply = await request({ type: "getSocialSignIn", url: sender.url }, sender);
    assert.equal(nativeCalls.length, 3);
    assert.equal(reply.provider, "google");
    assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);
  } finally {
    Date.now = realNow;
  }
});

const confirmationsKey = "socialSignInConfirmations";
const act = (action, record, fields = {}, from = sender) => request({
  type: "actOnSocialSignIn", pageUrl: "https://different.example/pretend", action,
  observation: { ...record, host: shop }, ...fields,
}, from);
const queuedConfirmations = () => session[confirmationsKey] ?? {};
const disabled = { type: "socialSignIn", enabled: false };
const locked = { type: "locked" };
const credentialList = { type: "credentialList", credentials: [] };
const fetchCredentials = () => request({ type: "getCredentials", url: sender.url }, popup);

async function unlock() {
  replies.unshift({ type: "unlocked" });
  await request({ type: "unlockWithPassword", password: "x" }, popup);
}

test("a failed disable cleanup is retried by a later disabled reply", async () => {
  local[SOCIAL_SIGN_IN_ENABLED_KEY] = true;
  local[unconfirmedKey] = { [shop]: observation("google") };
  failStorageOnce(chrome.storage.local, "remove", unconfirmedKey);

  replies = [disabled, disabled];
  assert.deepEqual(await lookup(popup, sender.url), disabled);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);
  assert.ok(local[unconfirmedKey], "the first removal failed");
  assert.deepEqual(await lookup(popup, sender.url), disabled);
  assert.equal(local[unconfirmedKey], undefined);
});

for (const [method, key] of [["remove", unconfirmedKey], ["set", SOCIAL_SIGN_IN_ENABLED_KEY], ["remove", confirmationsKey]]) {
  test(`restart finishes a failed disable ${method} of ${key} before re-enabling`, async () => {
    const current = observation("x");
    local[SOCIAL_SIGN_IN_ENABLED_KEY] = true;
    local[unconfirmedKey] = { [shop]: current };
    local[neverAskKey] = ["other.example"];
    replies = [locked];
    assert.deepEqual(await act("confirm", current), { type: "queued" });
    failStorageOnce(key === confirmationsKey ? chrome.storage.session : chrome.storage.local, method, key);

    replies = [disabled];
    assert.deepEqual(await lookup(popup, sender.url), disabled);
    resetSocialSignInStateForTests();

    replies = [enabled];
    // A native frame record can report the new preference without first loading the mirror.
    assert.deepEqual(await request({ type: "recordSocialSignIn", provider: "x", source: "frame" }, sender), enabled);
    assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);
    assert.equal(local[unconfirmedKey], undefined);
    assert.deepEqual(local[neverAskKey], ["other.example"]);
    assert.deepEqual(queuedConfirmations(), {});
  });
}

test("a failed off mirror write survives restart and blocks new observations while locked", async () => {
  local[SOCIAL_SIGN_IN_ENABLED_KEY] = true;
  local[unconfirmedKey] = { [shop]: observation("google") };
  failStorageOnce(chrome.storage.local, "set", SOCIAL_SIGN_IN_ENABLED_KEY);
  replies = [disabled];
  assert.deepEqual(await lookup(popup, sender.url), disabled);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true, "the mirror write failed");
  resetSocialSignInStateForTests();

  replies = [locked];
  assert.deepEqual(await click("x"), disabled);
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);
  assert.equal(local[unconfirmedKey], undefined);
});

test("page actions require the current observation on the sender's exact host", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  for (const result of [
    await act("confirm", { ...current, provider: "google" }),
    await act("confirm", { ...current, lastSeen: current.lastSeen + 1 }),
    await act("confirm", current, { observation: { ...current, host: "other.example" } }),
    await act("confirm", current, { entryId: "picked-on-page" }),
    await act("confirm", current, {}, { ...sender, frameId: 2 }),
    await act("never", current),
  ]) assert.deepEqual(result, { type: "error", message: "invalid_request" });
  assert.deepEqual(await act("confirm", current, {}, popup), { type: "error", message: "invalid_request" });
  assert.deepEqual(nativeCalls, []);
  assert.deepEqual(local[unconfirmedKey], { [shop]: current });

  replies = [confirmed("x")];
  assert.deepEqual(await act("confirm", current), confirmed("x"));
  assert.deepEqual(nativeCalls, [{
    type: "recordSocialSignIn", pageUrl: sender.url, provider: "x", source: "confirm", pairing: "proof",
  }], "a mismatched message.pageUrl is ignored");
  assert.equal(local[unconfirmedKey], undefined);
});

test("raw confirm records are refused at the runtime boundary", async () => {
  assert.equal(await request({ type: "recordSocialSignIn", source: "confirm", provider: "x" }, sender), "refused");
  assert.equal(await request({ type: "recordSocialSignIn", source: "cardConfirm", provider: "x",
    vaultBinding: "forged" }, sender), "refused");
  assert.deepEqual(nativeCalls, []);
});

test("dismiss removes just the observation and returns the scoped confirmed method", async () => {
  const current = observation("x");
  const other = observation("apple");
  local[unconfirmedKey] = { [shop]: current, "other.example": other };
  replies = [confirmed("google")];
  assert.deepEqual(await act("dismiss", current), confirmed("google"));
  assert.deepEqual(local[unconfirmedKey], { "other.example": other });
  assert.deepEqual(nativeCalls, [{ type: "getSocialSignIn", url: sender.url, pairing: "proof" }]);
});

test("only successful exact-host echoes clear the observation", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  for (const reply of [
    { type: "error", code: "refused" }, { type: "pairingRequired" },
    enabled, confirmed("google"), confirmed("x", "other.example"),
  ]) {
    replies = [reply];
    const result = await act("confirm", current);
    if (reply.type !== "socialSignIn") assert.deepEqual(result, reply);
    assert.deepEqual(local[unconfirmedKey], { [shop]: current });
    assert.deepEqual(queuedConfirmations(), {});
  }

  replies = [{ type: "socialSignIn", enabled: false }];
  assert.deepEqual(await act("confirm", current), { type: "socialSignIn", enabled: false });
  assert.equal(local[unconfirmedKey], undefined, "disabling clears through the global policy");
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], false);
});

test("a locked confirmation queues once and replays only Confirm after unlock", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [{ type: "locked" }, { type: "locked" }];
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  const records = Object.values(queuedConfirmations());
  assert.equal(records.length, 1);
  assert.equal(records[0].pageUrl, sender.url);
  assert.deepEqual(records[0].observation, current);
  assert.equal(typeof records[0].at, "number");
  assert.equal(Object.hasOwn(records[0], "entryId"), false);

  session[SOCIAL_SIGN_IN_PENDING_KEY] = { old: { pageUrl: sender.url, provider: "google", source: "click", at: Date.now() } };
  session[confirmationsKey].old = { pageUrl: sender.url, provider: "google", source: "confirm", at: Date.now() };
  replies = [confirmed("x")];
  await unlock();
  await flushSocialSignInQueue();
  assert.deepEqual(nativeCalls.slice(2), [
    { type: "unlockWithPassword", password: "x", pairing: "proof" },
    { type: "recordSocialSignIn", pageUrl: sender.url, provider: "x", source: "confirm", pairing: "proof" },
  ]);
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(session[SOCIAL_SIGN_IN_PENDING_KEY], undefined);
  assert.equal(local[unconfirmedKey], undefined);
});

test("a transport failure pauses replay without clearing the queue", async () => {
  const current = observation("x");
  const other = observation("apple");
  local[unconfirmedKey] = { [shop]: current, "other.example": other };
  replies = [locked, locked];
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  assert.deepEqual(await act("confirm", other, { observation: { ...other, host: "other.example" } },
    page("https://other.example/login")), { type: "queued" });

  const icons = [];
  chrome.action.setIcon = async ({ path }) => icons.push(path[16]);
  replies = [undefined]; // Chrome supplied no response, so the worker normalizes a transport error.
  await unlock();
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 3);
  assert.equal(Object.keys(queuedConfirmations()).length, 2);
  assert.match(icons.at(-1), /-locked/);

  replies = [credentialList, confirmed("x"), confirmed("apple", "other.example")];
  await fetchCredentials();
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 5);
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(local[unconfirmedKey], undefined);
});

test("a real relock after a transport pause clears the queue", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [locked];
  assert.deepEqual(await act("confirm", current), { type: "queued" });

  replies = [undefined];
  await unlock();
  await flushSocialSignInQueue();
  assert.equal(Object.keys(queuedConfirmations()).length, 1);
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 2);

  replies = [locked];
  assert.deepEqual(await lookup(), locked);
  assert.deepEqual(queuedConfirmations(), {});
  await unlock();
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 2);
  assert.deepEqual(local[unconfirmedKey][shop], current);
});

test("an unlock signal requested before a transport pause cannot resume replay", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [locked];
  assert.deepEqual(await act("confirm", current), { type: "queued" });

  const replayReceived = deferNative("recordSocialSignIn");
  await unlock();
  const flushed = flushSocialSignInQueue();
  const deliverReplay = await Promise.race([replayReceived, flushed]);
  assert.equal(typeof deliverReplay, "function");
  const credentialsReceived = deferNative("getCredentials");
  const credentials = fetchCredentials();
  const deliverCredentials = await credentialsReceived;
  deliverReplay(undefined);
  await flushed;

  deliverCredentials(credentialList);
  assert.deepEqual(await credentials, credentialList);
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 2);
  assert.equal(Object.keys(queuedConfirmations()).length, 1);
});

for (const [type, response] of [
  ["getCredentials", credentialList],
  ["getPasskeyProxyStatus", { type: "passkeyProxyStatus", unlocked: true, paired: true }],
]) {
  test(`an unlocked ${type} reply sent before the lock cannot start replay`, async () => {
    const current = observation("x");
    local[unconfirmedKey] = { [shop]: current };
    const icons = [];
    chrome.action.setIcon = async ({ path }) => icons.push(path[16]);
    replies = [credentialList];
    await fetchCredentials();

    const received = deferNative(type);
    const pending = request({ type, url: sender.url }, popup);
    const reply = await received;
    replies = [locked, locked];
    assert.deepEqual(await lookup(), locked);
    assert.deepEqual(await act("confirm", current), { type: "queued" });
    replies = [locked];
    reply(response);
    assert.equal((await pending).type, response.type);
    await flushSocialSignInQueue();
    assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 1);
    assert.equal(Object.keys(queuedConfirmations()).length, 1);
    assert.match(icons.at(-1), /-locked/);

    replies = [credentialList, confirmed("x")];
    await fetchCredentials();
    await flushSocialSignInQueue();
    assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 2);
    assert.deepEqual(queuedConfirmations(), {});
  });
}

test("a profile read failure leaves confirmation and observation available for retry", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [locked];
  assert.deepEqual(await act("confirm", current), { type: "queued" });

  failStorageOnce(chrome.storage.local, "get", unconfirmedKey);
  await unlock();
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 1);
  assert.equal(Object.keys(queuedConfirmations()).length, 1);
  assert.deepEqual(local[unconfirmedKey][shop], current);

  replies = [credentialList, confirmed("x")];
  await fetchCredentials();
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 2);
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(local[unconfirmedKey], undefined);
});

test("a locked re-click of the same provider preserves the queued confirmation", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [locked, locked];
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  assert.deepEqual(await click("x"), locked);
  const refreshed = local[unconfirmedKey][shop];
  assert.equal(refreshed.firstSeen, current.firstSeen);
  assert.ok(refreshed.lastSeen > current.lastSeen);

  replies = [confirmed("x")];
  await unlock();
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 2);
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(local[unconfirmedKey], undefined);
});

test("a locked re-click does not extend the confirmation's ten-minute lifetime", async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const current = observation("x");
    local[unconfirmedKey] = { [shop]: current };
    replies = [locked, locked];
    assert.deepEqual(await act("confirm", current), { type: "queued" });
    const confirmedAt = now;
    now += 9 * 60_000;
    assert.deepEqual(await click("x"), locked);
    assert.equal(Object.values(queuedConfirmations())[0].at, confirmedAt);
    assert.equal(local[unconfirmedKey][shop].lastSeen, now);

    now = confirmedAt + 10 * 60_000;
    await unlock();
    await flushSocialSignInQueue();
    assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 1);
    assert.deepEqual(queuedConfirmations(), {});
    assert.equal(local[unconfirmedKey][shop].provider, "x");
  } finally {
    Date.now = realNow;
  }
});

for (const dismiss of [false, true]) {
  test(`a queued confirmation is discarded after ${dismiss ? "dismissal and a new click" : "a different-provider click"}`, async () => {
    const current = observation("x");
    const provider = dismiss ? "x" : "apple";
    local[unconfirmedKey] = { [shop]: current };
    replies = dismiss ? [locked, locked, locked] : [locked, locked];
    assert.deepEqual(await act("confirm", current), { type: "queued" });
    if (dismiss) await act("dismiss", current);
    assert.deepEqual(await click(provider), locked);
    const replacement = local[unconfirmedKey][shop];
    assert.equal(replacement.provider, provider);
    assert.ok(replacement.firstSeen > current.firstSeen);

    await unlock();
    await flushSocialSignInQueue();
    assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 1);
    assert.deepEqual(queuedConfirmations(), {});
    assert.deepEqual(local[unconfirmedKey][shop], replacement);
  });
}

test("a delivered confirmation preserves a newer observation", async () => {
  const google = observation("google");
  local[unconfirmedKey] = { [shop]: google };
  replies = [{ type: "locked" }];
  assert.deepEqual(await act("confirm", google), { type: "queued" });

  const received = deferNative("recordSocialSignIn");
  await unlock();
  const flushed = flushSocialSignInQueue();
  const deliver = await Promise.race([received, flushed]);
  assert.equal(typeof deliver, "function", "the queued confirmation reached native messaging");
  const nativeReplay = nativeCalls.at(-1);
  assert.equal(nativeReplay.source, "confirm");
  assert.equal(nativeReplay.provider, "google");
  await click("x");
  deliver(confirmed("google"));
  await flushed;
  assert.equal(local[unconfirmedKey][shop].provider, "x");
  assert.deepEqual(queuedConfirmations(), {});
});

test("unlock discards expired and superseded confirmations before sending", async () => {
  const current = observation("x");
  const otherUrl = "https://other.example/login";
  const other = observation("apple");
  local[unconfirmedKey] = { [shop]: current, "other.example": other };
  replies = [{ type: "locked" }, { type: "locked" }];
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  assert.deepEqual(await act("confirm", other, { observation: { ...other, host: "other.example" } },
    page(otherUrl)), { type: "queued" });
  const expired = Object.values(queuedConfirmations()).find((record) => record.pageUrl === otherUrl);
  expired.at = Date.now() - 600_001;
  local[unconfirmedKey][shop] = observation("google");
  await unlock();
  await flushSocialSignInQueue();
  assert.deepEqual(nativeCalls.map((message) => message.type), [
    "recordSocialSignIn", "recordSocialSignIn", "unlockWithPassword",
  ]);
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(local[unconfirmedKey][shop].provider, "google");
});

test("unlocked-to-locked clears the queue and fences replay between sends", async () => {
  const current = observation("x");
  const other = observation("apple");
  local[unconfirmedKey] = { [shop]: current, "other.example": other };
  replies = [{ type: "locked" }, { type: "locked" }];
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  assert.deepEqual(await act("confirm", other, { observation: { ...other, host: "other.example" } },
    page("https://other.example/login")), { type: "queued" });
  const received = deferNative("recordSocialSignIn");
  await unlock();
  const flushed = flushSocialSignInQueue();
  const deliver = await Promise.race([received, flushed]);
  assert.equal(typeof deliver, "function");
  replies = [{ type: "locked" }];
  assert.deepEqual(await lookup(), { type: "locked" });
  deliver(confirmed("x"));
  await flushed;
  assert.deepEqual(nativeCalls.map((message) => message.type), [
    "recordSocialSignIn", "recordSocialSignIn", "unlockWithPassword", "recordSocialSignIn", "getSocialSignIn",
  ]);
  assert.deepEqual(queuedConfirmations(), {});
  assert.deepEqual(local[unconfirmedKey], { [shop]: current, "other.example": other });
});

test("an unlocking status with the setting off clears confirmations before replay", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [{ type: "locked" }];
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  replies = [{
    type: "passkeyProxyStatus", unlocked: true, paired: true,
    attachAllowed: true, enabled: true, rememberSocialSignIn: false,
  }, { type: "ok" }];
  await request({ type: "getPasskeyProxyStatus" }, popup);
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 1);
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(local[unconfirmedKey], undefined);
});

test("a failed session write leaves the observation and does not report a queued confirmation", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  chrome.storage.session.set = (_, callback) => {
    chrome.runtime.lastError = { message: "Session write failed" };
    try {
      callback();
    } finally {
      delete chrome.runtime.lastError;
    }
  };
  replies = [{ type: "locked" }];
  assert.deepEqual(await act("confirm", current), { type: "error" });
  assert.deepEqual(queuedConfirmations(), {});
  assert.deepEqual(local[unconfirmedKey], { [shop]: current });
});

test("a failed lock-time clear cannot replay the previous queue after unlock", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [{ type: "locked" }];
  assert.deepEqual(await act("confirm", current), { type: "queued" });
  const received = deferNative("recordSocialSignIn");
  await unlock();
  const flushed = flushSocialSignInQueue();
  const deliver = await Promise.race([received, flushed]);
  assert.equal(typeof deliver, "function");

  const remove = chrome.storage.session.remove;
  chrome.storage.session.remove = (keys, callback) => {
    chrome.storage.session.remove = remove;
    chrome.runtime.lastError = { message: "Session remove failed" };
    try {
      callback();
    } finally {
      delete chrome.runtime.lastError;
    }
  };
  replies = [{ type: "locked" }];
  await lookup();
  assert.equal(Object.keys(queuedConfirmations()).length, 1);
  deliver(confirmed("x"));
  await flushed;
  await unlock();
  await flushSocialSignInQueue();
  assert.equal(nativeCalls.filter((message) => message.source === "confirm").length, 2);
  assert.deepEqual(queuedConfirmations(), {});
  assert.deepEqual(local[unconfirmedKey], { [shop]: current });
});

test("a superseded confirmation is not queued when its native lock reply arrives", async () => {
  const current = observation("google");
  local[unconfirmedKey] = { [shop]: current };
  const received = deferNative("recordSocialSignIn");
  const confirming = act("confirm", current);
  const deliver = await Promise.race([received, confirming]);
  assert.equal(typeof deliver, "function");
  await click("x");
  deliver({ type: "locked" });
  assert.deepEqual(await confirming, { type: "locked" });
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(local[unconfirmedKey][shop].provider, "x");
});

test("only the tabless popup with an exact extension URL can act for a supplied HTTPS URL", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  const fields = { pageUrl: sender.url, entryId: "selected-login" };
  for (const from of [
    { id: popup.id }, { ...popup, id: "foreign" }, { ...popup, tab: { id: 5 } },
    { ...popup, url: extensionUrl("options.html") }, { ...popup, url: popup.url + "?other" },
  ]) {
    assert.equal(await act("confirm", current, fields, from), "refused");
    assert.equal(await request({ type: "clearSocialSignInNeverAsk" }, from), "refused");
  }
  for (const badFields of [
    { pageUrl: "http://shop.example/" }, { pageUrl: "https://www.shop.example/" },
    { observation: { ...current, host: shop, lastSeen: current.lastSeen + 1 } },
    { entryId: "" },
  ]) {
    assert.deepEqual(await act("confirm", current, { ...fields, ...badFields }, popup),
      { type: "error", message: "invalid_request" });
  }
  assert.equal(await request({ type: "clearSocialSignInNeverAsk" }, sender), "refused");
  assert.deepEqual(nativeCalls, []);
});

for (const action of ["never", "dismiss"]) {
  test(`popup ${action} rejects an entryId without changing storage`, async () => {
    const current = observation("x");
    local[unconfirmedKey] = { [shop]: current };
    local[neverAskKey] = ["previous.example"];
    const before = structuredClone({ local, session });

    assert.deepEqual(await act(action, current, { pageUrl: sender.url, entryId: "selected-login" }, popup),
      { type: "error", message: "invalid_request" });
    assert.deepEqual({ local, session }, before);
  });
}

test("popup Never rejects a stale observation without changing storage", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  local[neverAskKey] = ["previous.example"];
  const before = structuredClone({ local, session });
  const stale = { ...current, lastSeen: current.lastSeen + 1 };

  assert.deepEqual(await act("never", stale, { pageUrl: sender.url }, popup),
    { type: "error", message: "invalid_request" });
  assert.deepEqual({ local, session }, before);
});

test("popup Never updates the exact observation and exception in one write and Reset clears only exceptions", async () => {
  const current = observation("x");
  const previous = Array.from({ length: 500 }, (_, i) => `site-${i}.example`);
  local[unconfirmedKey] = { [shop]: current };
  local[neverAskKey] = previous;
  local[SOCIAL_SIGN_IN_ENABLED_KEY] = true;
  const writes = [];
  const set = chrome.storage.local.set;
  chrome.storage.local.set = (values, callback) => {
    writes.push(structuredClone(values));
    set(values, callback);
  };

  assert.deepEqual(await act("never", current, { pageUrl: sender.url }, popup), { type: "ok" });
  assert.deepEqual(writes, [{ [unconfirmedKey]: {}, [neverAskKey]: [...previous.slice(1), shop] }]);
  await click("x");
  assert.equal(local[unconfirmedKey]?.[shop], undefined);
  await click("x", page("https://www.shop.example/login"));
  const sibling = local[unconfirmedKey]["www.shop.example"];
  assert.equal(sibling.provider, "x");

  assert.deepEqual(await request({ type: "clearSocialSignInNeverAsk" }, popup), { type: "ok" });
  assert.deepEqual(local[neverAskKey], []);
  assert.deepEqual(local[unconfirmedKey], { "www.shop.example": sibling });
  assert.equal(local[SOCIAL_SIGN_IN_ENABLED_KEY], true);
  await click("x");
  assert.equal(local[unconfirmedKey][shop].provider, "x");

  const live = local[unconfirmedKey][shop];
  assert.deepEqual(await act("dismiss", live, { pageUrl: sender.url }, popup), { type: "ok" });
  assert.deepEqual(local[unconfirmedKey], { "www.shop.example": sibling });
  assert.deepEqual(local[neverAskKey], []);
});

test("popup confirmation keeps its selected entry through replay before the unlocked popup lookup", async () => {
  const current = observation("x");
  local[unconfirmedKey] = { [shop]: current };
  replies = [{ type: "locked" }];
  const entryId = "selected-login";
  assert.deepEqual(await act("confirm", current, { pageUrl: sender.url, entryId }, popup), { type: "queued" });
  assert.equal(Object.values(queuedConfirmations())[0].entryId, entryId);

  const received = deferNative("recordSocialSignIn");
  await unlock();
  const settled = flushSocialSignInQueue();
  const deliver = await Promise.race([received, settled]);
  assert.equal(typeof deliver, "function");
  replies = [confirmed("x")];
  const lookingUp = lookup(popup, sender.url);
  await new Promise(setImmediate);
  const requestedBeforeReplay = nativeCalls.some((message) => message.type === "getSocialSignIn");
  deliver(confirmed("x"));
  assert.deepEqual(await lookingUp, confirmed("x"));
  await settled;
  assert.equal(requestedBeforeReplay, false);
  assert.deepEqual(nativeCalls.filter((message) => message.source === "confirm"), Array(2).fill({
    type: "recordSocialSignIn", pageUrl: sender.url, provider: "x", source: "confirm", entryId, pairing: "proof",
  }));
  assert.deepEqual(queuedConfirmations(), {});
  assert.equal(local[unconfirmedKey], undefined);
});

const vaultBinding = "75a6b0d1-438b-4d3e-83d9-f4ba22df0df5:42";
const noLogin = { ...enabled, hasMatchingLogin: false, vaultBinding };
const unavailableCard = { type: "socialSaveCardUnavailable" };
const shownKey = "socialSaveCardShown";
const delayedClickId = "bb95c497-47a5-4d6c-bf67-d37371b47022";
function cardFixture(t, age = 1000) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const original = { provider: "google", firstSeen: now - age, lastSeen: now - age };
  const trigger = { navigationStart: now };
  local[unconfirmedKey] = { [shop]: original };
  const other = page(sender.url, { tab: { id: 8, windowId: 1 }, documentId: "other-doc" });
  const frames = new Map([[7, { ...sender }], [8, { ...other }]]);
  const shows = [];
  const delivered = [];
  const state = {};
  chrome.webNavigation = { getFrame: async ({ tabId }) => frames.get(tabId) };
  chrome.tabs = { sendMessage: async (tabId, message, target) => {
    delivered.push({ tabId, message, target });
    if (message.type !== "socialSaveCardShow") return;
    shows.push(message);
    const ack = { type: "socialSaveCardMounted", cardId: message.cardId };
    return state.ack ? state.ack(ack) : ack;
  } };
  return {
    original, frames, shows, delivered, other, state,
    advance: (ms) => { now += ms; },
    requestCard: (from = sender) => request({ type: "socialSaveCardRequest", trigger }, from),
    visible: (from = sender, cardId = shows.at(-1)?.cardId) =>
      request({ type: "socialSaveCardVisible", cardId }, from),
    action: (action, from = sender, cardId = shows.at(-1)?.cardId) =>
      request({ type: "socialSaveCardAction", cardId, action, provider: "apple",
        pageUrl: "https://ignored.example", host: "ignored.example", entryId: "ignored", vaultBinding: "ignored" }, from),
  };
}

test("social save rejects a different provider or click before the OAuth observation is written", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin];
  const trigger = { provider: "github", clickId: delayedClickId, clickedAt: f.original.lastSeen };
  const requestReturn = () => request({ type: "socialSaveCardRequest", trigger }, sender);
  assert.deepEqual(await requestReturn(), unavailableCard);
  local[unconfirmedKey][shop] = { ...f.original, provider: "github", clickId: "9d1c29b1-f7ef-47d7-b6a6-914e0614ad3e" };
  assert.deepEqual(await requestReturn(), unavailableCard);
  assert.equal(f.shows.length, 0);
  assert.equal(nativeCalls.length, 0);
});

for (const kind of ["landing", "popup return"]) {
  test(`social save keeps the trusted click time received after ${kind}`, async (t) => {
    const f = cardFixture(t);
    delete local[unconfirmedKey];
    const boundary = Date.now();
    const clickedAt = boundary - 1;
    const trigger = kind === "landing" ? { navigationStart: boundary }
      : { provider: "github", clickId: delayedClickId, clickedAt };
    const from = kind === "landing" ? f.other : sender;
    const requestCard = () => request({ type: "socialSaveCardRequest", trigger }, from);
    assert.deepEqual(await requestCard(), unavailableCard);
    f.advance(1000);
    replies = [noLogin, noLogin];
    await request({ type: "recordSocialSignIn", provider: "github", source: "click",
      clickedAt, clickId: delayedClickId }, sender);
    const observation = { provider: "github", firstSeen: clickedAt, lastSeen: clickedAt, clickId: delayedClickId };
    assert.deepEqual(local[unconfirmedKey][shop], observation);
    assert.deepEqual(await requestCard(), { type: "socialSaveCardMounted" });
    assert.deepEqual(f.shows[0].observation, observation);
  });
}

for (const [label, age, reply, eligible] of [
  ["inclusive ten-minute boundary", 600_000, noLogin, true],
  ["expired click", 600_001, noLogin, false],
  ["missing match bit", 1000, enabled, false],
  ["older bridge without a vault binding", 1000, { ...enabled, hasMatchingLogin: false }, false],
  ["matching Login", 1000, { ...enabled, hasMatchingLogin: true }, false],
  ["disabled", 1000, { ...noLogin, enabled: false }, false],
  ["locked", 1000, { type: "locked" }, false],
  ["unpaired", 1000, { type: "pairingRequired" }, false],
  ["transport failure", 1000, { type: "error", code: "connection_unavailable" }, false],
]) {
  test(`social save eligibility requires explicit absence and a recent click (${label})`, async (t) => {
    const f = cardFixture(t, age);
    replies = [reply];
    assert.deepEqual(await f.requestCard(), eligible ? { type: "socialSaveCardMounted" } : unavailableCard);
    assert.equal(f.shows.length, Number(eligible));
    if (eligible) {
      assert.deepEqual(nativeCalls, [{
        type: "getSocialSignIn", url: sender.url, pairing: "proof", forSaveCard: true,
      }]);
      assert.deepEqual(f.delivered[0], {
        tabId: 7, target: { frameId: 0, documentId: "doc" },
        message: { type: "socialSaveCardShow", cardId: f.shows[0].cardId, pageUrl: sender.url,
          origin: sender.origin, host: shop, provider: "google", deadlineMs: Date.now() + 60_000,
          observation: f.original },
      });
      assert.equal(local[shownKey], undefined);
      assert.deepEqual(await f.visible(), { type: "ok" });
    }
  });
}

test("social save rejects invalid and replaced top-frame senders and sibling observations", async (t) => {
  const f = cardFixture(t);
  const sibling = "https://accounts.shop.example/login";
  for (const from of [
    page("http://shop.example/login"), { ...sender, frameId: 1 },
    { ...sender, documentLifecycle: "prerender" }, { ...sender, documentId: "replaced" },
    { ...sender, url: sender.url + "#changed" }, { ...sender, origin: "https://other.example" },
  ]) assert.deepEqual(await f.requestCard(from), unavailableCard);
  const siblingSender = page(sibling);
  f.frames.set(7, siblingSender);
  assert.deepEqual(await f.requestCard(siblingSender), unavailableCard);
  assert.equal(f.shows.length, 0);
  assert.equal(nativeCalls.length, 0);
});

test("social save consumes a bound visible card once and ignores payload-supplied fields", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin, confirmed("google")];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.action("save"), unavailableCard);
  assert.deepEqual(await f.action("never"), unavailableCard);
  assert.deepEqual(await f.visible(f.other), unavailableCard);
  assert.deepEqual(await f.visible(), { type: "ok" });
  for (const from of [f.other, { ...sender, documentId: "replaced" }, { ...sender, url: sender.url + "#changed" }]) {
    assert.deepEqual(await f.action("save", from), unavailableCard);
  }
  assert.deepEqual(await f.action("save", sender, "wrong-id"), unavailableCard);
  assert.deepEqual(await Promise.all([f.action("save"), f.action("save")]), [{ type: "ok" }, unavailableCard]);
  assert.deepEqual(nativeCalls.filter((m) => m.type === "recordSocialSignIn"), [{
    type: "recordSocialSignIn", source: "cardConfirm", pageUrl: sender.url, provider: "google",
    vaultBinding, pairing: "proof",
  }]);
  assert.equal(local[unconfirmedKey], undefined);
});

for (const type of ["locked", "socialSignInStale"]) {
  test(`a native ${type} reply on social Save is correlated and never queues`, async (t) => {
    const f = cardFixture(t);
    replies = [noLogin, { type }];
    assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
    assert.deepEqual(await f.visible(), { type: "ok" });
    assert.deepEqual(await f.action("save"), { type: "locked" });
    assert.equal(session.socialSignInConfirmations, undefined);
    assert.deepEqual(local[unconfirmedKey][shop], f.original);
  });
}

for (const status of [
  { type: "locked" }, { type: "pairingRequired" }, { type: "error", code: "connection_unavailable" },
  { type: "passkeyProxyStatus", paired: true, unlocked: true, rememberSocialSignIn: false },
]) {
  test(`a delayed social eligibility reply cannot mount after ${JSON.stringify(status)}`, async (t) => {
    const f = cardFixture(t);
    let finish;
    replies = [(reply) => { finish = () => reply(noLogin); }, status];
    const pending = f.requestCard();
    await new Promise(setImmediate);
    assert.equal(typeof finish, "function");
    await lookup();
    finish();
    assert.deepEqual(await pending, unavailableCard);
    assert.equal(f.shows.length, 0);
  });
}

test("close and deadline preserve the click, and a visible click stays spent across restart", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.action("close"), { type: "ok" });
  assert.deepEqual(local[unconfirmedKey][shop], f.original);

  replies = [noLogin];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.visible(), { type: "ok" });
  f.advance(60_000);
  assert.deepEqual(await f.action("close"), unavailableCard);
  assert.deepEqual(local[unconfirmedKey][shop], f.original);
  resetSocialSignInStateForTests();
  assert.deepEqual(await f.requestCard(f.other), unavailableCard);

  replies = [noLogin, noLogin];
  await click();
  assert.equal(local[unconfirmedKey][shop].firstSeen, f.original.firstSeen);
  assert.ok(local[unconfirmedKey][shop].lastSeen > f.original.lastSeen);
  assert.deepEqual(await f.requestCard(f.other), unavailableCard, "the newer click postdates the original landing");
  f.advance(1);
  const next = { ...f.other, documentId: "next-doc" };
  f.frames.set(next.tab.id, next);
  assert.deepEqual(await request({ type: "socialSaveCardRequest", trigger: { navigationStart: Date.now() } }, next),
    { type: "socialSaveCardMounted" });
});

for (const action of ["notNow", "never"]) {
  test(`${action} deletes only the card observation and Never writes its exact host atomically`, async (t) => {
    const f = cardFixture(t, 600_000);
    const sibling = "accounts.shop.example";
    local[unconfirmedKey][sibling] = observation("apple");
    const writes = [];
    const set = chrome.storage.local.set;
    chrome.storage.local.set = (values, callback) => {
      writes.push(values);
      set(values, callback);
    };
    replies = [noLogin];
    assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
    assert.deepEqual(await request({
      type: "actOnSocialSignIn", action: "never", observation: { ...f.original, host: shop },
    }, sender), { type: "error", message: "invalid_request" });
    if (action === "never") assert.deepEqual(await f.visible(), { type: "ok" });
    f.advance(1);
    assert.deepEqual(await f.action(action), { type: "ok" });
    assert.deepEqual(Object.keys(local[unconfirmedKey]), [sibling]);
    if (action === "never") {
      assert.deepEqual(writes.at(-1), {
        [unconfirmedKey]: { [sibling]: local[unconfirmedKey][sibling] }, [neverAskKey]: [shop],
      });
    } else assert.equal(local[neverAskKey], undefined);
  });
}

test("a new click survives cleanup of an earlier in-flight social Save", async (t) => {
  const f = cardFixture(t);
  let finish;
  replies = [noLogin, (reply) => { finish = () => reply(confirmed("google")); }, noLogin];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.visible(), { type: "ok" });
  const saving = f.action("save");
  await new Promise(setImmediate);
  assert.equal(typeof finish, "function");
  f.advance(1);
  await click();
  const replacement = local[unconfirmedKey][shop];
  assert.ok(replacement.lastSeen > f.original.lastSeen);
  finish();
  assert.deepEqual(await saving, { type: "ok" });
  assert.deepEqual(local[unconfirmedKey][shop], replacement);
});

test("stale receipts at the host cap cannot evict an acknowledged click", async (t) => {
  const f = cardFixture(t);
  const stale = { provider: "apple", firstSeen: Date.now() - 500, lastSeen: Date.now() - 500 };
  local[shownKey] = Object.fromEntries(
    Array.from({ length: 199 }, (_, index) => [`closed-${index}.example`, stale]),
  );
  const otherHost = "still-live.example";
  local[unconfirmedKey][otherHost] = stale;
  local[shownKey][otherHost] = stale;
  replies = [noLogin, noLogin];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.visible(), { type: "ok" });
  assert.deepEqual(await f.action("close"), { type: "ok" });
  resetSocialSignInStateForTests();
  assert.deepEqual(await f.requestCard(f.other), unavailableCard);
  assert.deepEqual(local[shownKey], { [shop]: f.original, [otherHost]: stale });
});

test("a failed visible receipt write retires the social card", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  failStorageOnce(chrome.storage.local, "set", shownKey);
  assert.deepEqual(await f.visible(), unavailableCard);
  assert.deepEqual(await f.action("save"), unavailableCard);
  assert.deepEqual(await f.action("never"), unavailableCard);
  assert.deepEqual(local[unconfirmedKey][shop], f.original);
});

test("an unseen social contender releases a second tab without spending the click", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin, noLogin];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.requestCard(f.other), { type: "socialSaveCardWaiting" });
  assert.equal(f.shows.length, 1);
  assert.deepEqual(await f.action("unavailable"), { type: "ok" });
  await new Promise(setImmediate);
  assert.deepEqual(f.delivered.at(-1), { tabId: 8, target: { frameId: 0, documentId: "other-doc" },
    message: { type: "socialSaveCardRetry", pageUrl: f.other.url, origin: f.other.origin } });
  assert.equal((await f.requestCard(f.other)).type, "socialSaveCardMounted");
  assert.equal(nativeCalls.filter((m) => m.type === "getSocialSignIn").length, 2);
});

for (const timing of ["before notification", "after notification"]) {
  test(`a stale request preserves the current social waiter (${timing})`, async (t) => {
    const f = cardFixture(t);
    const trigger = { navigationStart: Date.now() };
    const current = { ...f.original, clickId: delayedClickId };
    const stale = { ...current, clickId: "9d1c29b1-f7ef-47d7-b6a6-914e0614ad3e" };
    local[unconfirmedKey][shop] = current;
    const requestObservation = (observation) =>
      request({ type: "socialSaveCardRequest", trigger, observation }, f.other);
    const retries = () => f.delivered.filter(({ message }) => message.type === "socialSaveCardRetry");
    const release = async () => {
      assert.deepEqual(await f.action("unavailable"), { type: "ok" });
      await new Promise(setImmediate);
    };
    replies = [noLogin, noLogin];
    assert.deepEqual(await f.requestCard(), { type: "socialSaveCardMounted" });
    assert.deepEqual(await requestObservation(current), { type: "socialSaveCardWaiting" });
    assert.equal(retries().length, 0);
    if (timing === "after notification") {
      await release();
      assert.equal(retries().length, 1);
    }

    assert.deepEqual(await requestObservation(stale), unavailableCard);
    if (timing === "before notification") await release();
    else await new Promise(setImmediate);
    assert.equal(retries().length, timing === "before notification" ? 1 : 2);
    assert.deepEqual(retries().at(-1), {
      tabId: f.other.tab.id, target: { frameId: 0, documentId: f.other.documentId },
      message: { type: "socialSaveCardRetry", pageUrl: f.other.url, origin: f.other.origin },
    });
    assert.deepEqual(await requestObservation(current), { type: "socialSaveCardMounted" });
    assert.deepEqual(f.shows.at(-1).observation, current);
    assert.equal(nativeCalls.filter((m) => m.type === "getSocialSignIn").length, 2);
  });
}

test("an early Not now consumes the card before a delayed acknowledgement", async (t) => {
  const f = cardFixture(t);
  let finish;
  f.state.ack = (ack) => new Promise((resolve) => { finish = () => resolve(ack); });
  replies = [noLogin];
  const pending = f.requestCard();
  await new Promise(setImmediate);
  assert.equal(f.shows.length, 1);
  assert.deepEqual(await f.action("notNow"), { type: "ok" });
  assert.equal(local[unconfirmedKey], undefined);
  finish();
  assert.deepEqual(await pending, unavailableCard);
  assert.deepEqual(await f.visible(), unavailableCard);
});

test("a late mount acknowledgement cannot revive a retired social card", async (t) => {
  const f = cardFixture(t);
  let finish;
  f.state.ack = (ack) => new Promise((resolve) => { finish = () => resolve(ack); });
  replies = [noLogin];
  const pending = f.requestCard();
  await new Promise(setImmediate);
  assert.equal(f.shows.length, 1);
  f.advance(1001);
  finish();
  assert.deepEqual(await pending, unavailableCard);
  assert.deepEqual(await f.visible(), unavailableCard);
  assert.equal(local[shownKey], undefined);
});

test("an observed lock dismisses the mounted social card and preserves the observation", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin, { type: "locked" }];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.visible(), { type: "ok" });
  await lookup();
  assert.deepEqual(f.delivered.at(-1), {
    tabId: 7, target: { frameId: 0, documentId: "doc" },
    message: { type: "socialSaveCardDismiss", cardId: f.shows[0].cardId, reason: "locked" },
  });
  assert.deepEqual(await f.action("save"), unavailableCard);
  assert.deepEqual(local[unconfirmedKey][shop], f.original);
});

test("disabling social sign-in clears the persisted visibility receipt", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin, { ...noLogin, enabled: false }];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.deepEqual(await f.visible(), { type: "ok" });
  assert.ok(local[shownKey][shop]);
  await lookup();
  assert.equal(local[shownKey], undefined);
  assert.equal(local[unconfirmedKey], undefined);
});

test("a delayed timer cannot reserve the tab past an unseen card's deadline", async (t) => {
  const f = cardFixture(t);
  replies = [noLogin, noLogin];
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  f.advance(60_000);
  assert.equal((await f.requestCard()).type, "socialSaveCardMounted");
  assert.notEqual(f.shows[0].cardId, f.shows[1].cardId);
});
