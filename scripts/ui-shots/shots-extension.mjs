// The extension's screenshots: its real pages and content scripts on stubbed chrome APIs. `page` is
// a file of extension/, `site` a page of the invented shop below with the content scripts loaded.
const POPUP = { width: 360, height: 600 };
const SITE = { width: 1000, height: 680 };
const row = (id, title, username, url, extra = {}) => ({ id, title, username, url, entryType: "Login", hasTotp: false, hasPasskey: false, ...extra });
const LOGINS = [
  row("1", "GitHub", "nora.lindqvist", "https://github.com/login", { hasTotp: true, hasPasskey: true, signInProvider: "passkey" }),
  row("2", "GitHub (studio)", "nora@studio-maple.example", "https://github.com/login", { signInProvider: "google" }),
  row("3", "Google", "nora.lindqvist@mail.example", "https://accounts.google.com", { hasTotp: true }),
  row("4", "Nordbank", "88231194", "https://online.nordbank.example", { hasTotp: true }),
  row("5", "Municipal Library of Greater Stockholm, reading room reservations", "nora.lindqvist+library-reservations-2024@mail.example", "https://library.example"),
  row("6", "Spotify", "nora.lindqvist", "https://accounts.spotify.com", { signInProvider: "facebook" }),
  row("7", "Thermostat", "", ""),
];
const list = (credentials) => ({ type: "credentialList", credentials });
const IDENTITIES = {
  type: "identityList",
  entries: [{ id: "p1", kind: "person", title: "Nora Lindqvist", username: "", addressIds: ["a1", "a2"] }, { id: "p2", kind: "person", title: "Emil Lindqvist", username: "", addressIds: ["a1"] }, { id: "a3", kind: "address", title: "Parents", username: "Kyiv", addressIds: [] }],
  addresses: [{ id: "a1", title: "Home", username: "Nora Lindqvist" }, { id: "a2", title: "Studio Maple office", username: "Nora Lindqvist" }, { id: "a3", title: "Parents", username: "Kyiv" }],
};
const CARDS = { type: "cardList", cards: [{ id: "c1", brand: "Visa", last4: "4242", holder: "Nora Lindqvist" }, { id: "c2", brand: "Mastercard", last4: "4444", holder: "Studio Maple AB" }, { id: "c3", brand: "American Express", last4: "0005", holder: "Nora Lindqvist" }] };
const READY = {
  getUnlockOptions: { type: "unlockOptions", deviceUnlock: false, touchId: false, deviceFailures: 0, deviceBlocked: false },
  getCredentials: list(LOGINS.slice(0, 2)), listEntries: list(LOGINS), searchEntries: list(LOGINS.slice(2, 4)),
  getIdentityList: IDENTITIES, getIdentitySuggestions: IDENTITIES, getCardSuggestions: CARDS,
  getSocialSignIn: { type: "socialSignIn", enabled: true, provider: null, host: null },
  getPasskeyProxyStatus: { type: "passkeyProxyStatus", proxyState: "active", enabled: true },
  getTotp: { type: "totp", code: "492817", secondsRemaining: 21, period: 30 },
  generatePassword: { type: "generatedPassword", password: "vK7#mQ2x!tRw9ZpLd4Yc" },
  startPairing: { type: "pairingStarted" },
  getGeneratedPasswordHistory: { type: "generatedPasswordHistory", entries: [
    { id: "g1", password: "vK7#mQ2x!tRw9ZpLd4Yc", url: "https://github.com", title: "GitHub", createdAt: Date.now() - 3_600_000 },
    { id: "g2", password: "tq8!LmZ2#dKf0", url: "https://shop.oakpine.example", title: "", createdAt: Date.now() - 90_000_000 },
  ] },
};
const LONG_TITLE = "Stadtbibliothek Stockholm, internationale Fernleihe und Lesesaalreservierungen";
const LONG_USER = "nora.lindqvist+international-office-reservations-and-travel@studio-maple.example";
const LONG_SHOP = "store.long-checkout-name-for-international-orders.orders.oakpine.example:8443";
const LONG_PROCESSOR = "secure.payments-provider-for-international-credit-card-payments.processor.example:9443";
const LONG_LOGIN = row("long", LONG_TITLE, LONG_USER, `https://${LONG_SHOP}/login`, { hasTotp: true });
const MANY_LOGINS = [LONG_LOGIN, ...Array.from({ length: 49 }, (_, i) =>
  row(`many-${i}`, `Oak & Pine account ${i + 2}`, `studio+${i + 2}@maple.example`, "https://github.com/login"))];
const CARD_ENTRIES = CARDS.cards.map((card) =>
  row(card.id, `${card.brand} •••• ${card.last4}`, card.holder, "", { entryType: "Card" }));
const LOCKED = { ...READY, getCredentials: { type: "locked" }, listEntries: { type: "locked" }, searchEntries: { type: "locked" }, getIdentityList: { type: "locked" }, getIdentitySuggestions: { type: "locked" }, getCardSuggestions: { type: "locked" } };
const UNPAIRED = { ...READY, getCredentials: { type: "pairingRequired" }, listEntries: { type: "pairingRequired" }, searchEntries: { type: "pairingRequired" } };
const prompt = (kind, extra) => ({ ...READY, getPrompt: { type: "prompt", prompt: { id: "x1", kind, origin: "https://shop.oakpine.example", state: "ready", username: "nora@lindqvist.example", accounts: [], ...extra } } });

const site = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><style>
body{margin:0;font:16px/1.45 Georgia,serif;color:#2b2a26;background:#f4f1ea}header{padding:20px 40px;background:#28483a;color:#fff;font-size:20px}
main{width:380px;margin:44px 0 0 80px;padding:28px;background:#fff;border-radius:4px}h1{margin:0 0 18px;font-size:24px}label{display:block;margin:12px 0 4px;font-size:14px}
input{box-sizing:border-box;width:100%;height:42px;padding:0 12px;border:1px solid #b9b3a4;border-radius:4px;font:inherit}button{margin-top:18px;height:42px;padding:0 22px;border:0;border-radius:4px;background:#28483a;color:#fff;font:inherit}
@media(prefers-color-scheme:dark){body{background:#1d201e;color:#eee}main{background:#2a2e2b}input{background:#1d201e;color:#eee;border-color:#666}}
</style><header>Oak &amp; Pine</header><main><h1>${title}</h1><form method="post" action="/submit">${body}</form></main></html>`;
export const SITES = {
  login: site("Sign in", '<label for="u">Email</label><input id="u" name="email" type="email" autocomplete="username"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password"><button type="submit">Sign in</button>'),
  register: site("Create an account", '<label for="g">First name</label><input id="g" name="firstName" autocomplete="given-name"><label for="f">Last name</label><input id="f" name="lastName" autocomplete="family-name"><label for="e">Email</label><input id="e" name="email" type="email" autocomplete="email"><label for="p">Password</label><input id="p" name="new-password" type="password" autocomplete="new-password"><button type="submit">Create account</button>'),
  checkout: site("Payment", '<label for="n">Card number</label><input id="n" name="cardnumber" autocomplete="cc-number"><label for="h">Name on card</label><input id="h" autocomplete="cc-name"><label for="x">Expiry date</label><input id="x" autocomplete="cc-exp"><label for="c">CVC</label><input id="c" autocomplete="cc-csc"><button type="submit">Pay 48.00</button>'),
};

const click = (selector) => (page) => page.locator(selector).first().click();
const category = (index) => async (page) => {
  await click("#category-btn")(page);
  await page.locator("#category-menu .category-option").nth(index).click();
};
const enterPassword = async (page) => {
  await page.locator("#unlock-password").fill("a fictitious password");
  await page.locator("#unlock-password").press("Enter");
  await page.locator("#unlock-error").waitFor();
};
const checkRowHeights = async (rows) => {
  const heights = await rows.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
  if (!heights.length || heights.some((height) => height < 52 || height > 56 || height !== heights[0])) {
    throw new Error("The normal popup rows are not uniformly compact");
  }
};
const focusRow = async (page) => {
  if (await page.locator(":focus").getAttribute("id") !== "vault-search") throw new Error("Vault search did not get focus");
  const rows = page.locator("#list .entry-row");
  await checkRowHeights(rows);
  const fill = rows.first().locator(".row-primary");
  const before = await fill.boundingBox();
  for (let n = 0; n < 6 && !(await page.locator(".row-primary:focus-visible").count()); n++) {
    await page.keyboard.press("Tab");
  }
  if (!(await page.locator(".row-primary:focus-visible").count())) throw new Error("Could not reach Fill from the keyboard");
  await page.keyboard.press("Tab");
  const after = await fill.boundingBox();
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Copy controls moved the Fill button");
  const copy = page.locator(".row-copy:focus-visible");
  if (!(await copy.count()) || await copy.evaluate((node) => getComputedStyle(node).opacity) !== "1") {
    throw new Error("Copy action did not become visible on keyboard focus");
  }
};
const hosted = (topHost, recipients, cards = CARDS.cards, via = []) => ({
  tabUrl: `https://${topHost}/checkout`,
  frames: [{ frameId: 0, url: `https://${topHost}/checkout` }, ...recipients.map((recipient, i) => ({
    frameId: i + 1, url: `https://${recipient}/pay`,
  }))],
  replies: { ...READY, prepareHostedCard: {
    type: "hostedCardChoices", topHost, cards, token: "lab-approval",
    groups: recipients.map((recipient, i) => ({ id: `group-${i}`, recipient, via, kinds: ["number", "expiry", "cvc"], frames: recipients.length > 1 ? 1 : 3 })),
  } },
});
const hostedApproval = async (page) => {
  await click("#hosted-card-open")(page);
  const choice = page.locator(".hosted-card-choice").first();
  await choice.waitFor();
  const panel = page.locator("#hosted-card-panel");
  const noOverflow = await panel.evaluate((node) => node.scrollWidth <= node.clientWidth);
  if (!noOverflow) throw new Error("Checkout approval has horizontal overflow");
  const hosts = page.locator("#hosted-card-hosts");
  if (await choice.getAttribute("aria-describedby") !== "hosted-card-hosts" || !(await hosts.count())) {
    throw new Error("The focused choice does not describe the page and recipient");
  }
  for (const [selector, port] of [[".hosted-card-top", ":8443"], [".hosted-card-destination", ":9443"]]) {
    const text = await hosts.locator(selector + " .hosted-card-host-value").textContent();
    if (!text.endsWith(port)) throw new Error("Checkout approval did not display the full host");
  }
};
/** Clicks the MyPass key inside a field: it sits at the field's right edge in a closed shadow root. */
const fieldKey = (selector) => async (page) => {
  const input = page.locator(selector);
  const box = await input.boundingBox();
  await page.mouse.click(box.x + box.width - 20, box.y + box.height / 2);
  await page.locator('[data-mypass-inline-panel]').waitFor();
};
/** Mounts one of the page sheets with its real controller, as its content script would. */
const sheet = (global, model) => (page) => page.evaluate(([name, value]) => {
  const controller = window[name].createController({ document, send: async () => ({ type: "ok" }), onObservationChanged: () => {} });
  const deadline = Date.now() + 60_000;
  if (!controller.show({ ...value, deadlineMs: deadline, approvalCutoffMs: deadline - 5_000 })) throw new Error(`${name} refused the model`);
}, [global, model]);
const SHOP = "https://shop.oakpine.example";
const passkey = (extra) => ({ kind: "get", requestId: 7, sheetId: "s1", originUrl: SHOP, rpId: "oakpine.example", matches: [{ id: "1", title: "Oak & Pine Store", username: "nora@lindqvist.example" }], ...extra });

// Every state is captured in English and German. The long models and 180 px popup viewport
// additionally exercise the wrapping room available when 360 px of chrome is viewed at 200%.
const englishShots = [
  { name: "ext-popup-site", page: "popup.html", replies: READY, size: POPUP },
  { name: "ext-popup-category-menu", page: "popup.html", replies: READY, size: POPUP, run: click("#category-btn") },
  { name: "ext-popup-list-all", page: "popup.html", replies: READY, size: POPUP, run: async (page) => {
    await category(2)(page);
    await page.locator("#list .entry-row").first().waitFor();
    await checkRowHeights(page.locator("#list .entry-row"));
  } },
  { name: "ext-popup-people", page: "popup.html", replies: READY, size: POPUP, run: category(7) },
  { name: "ext-popup-card-list", page: "popup.html", replies: { ...READY, listEntries: list(CARD_ENTRIES) }, size: POPUP, run: category(6) },
  { name: "ext-popup-single", page: "popup.html", replies: { ...READY, getCredentials: list(LOGINS.slice(0, 1)) }, size: POPUP },
  { name: "ext-popup-many", page: "popup.html", replies: { ...READY, getCredentials: list(MANY_LOGINS) }, size: POPUP, tabUrl: LONG_LOGIN.url },
  { name: "ext-popup-many-end", page: "popup.html", replies: { ...READY, getCredentials: list(MANY_LOGINS) }, size: POPUP, tabUrl: LONG_LOGIN.url, run: async (page) => {
    const list = page.locator("#list");
    if (await list.locator(".entry-row").count() !== 50) throw new Error("The popup dropped results");
    await list.locator(".row-primary").last().focus();
    if (await list.evaluate((node) => node.scrollTop === 0)) throw new Error("The final row is outside the scrollable list");
  } },
  { name: "ext-popup-keyboard", page: "popup.html", replies: READY, size: POPUP, run: focusRow },
  { name: "ext-popup-narrow-totp", page: "popup.html", replies: { ...READY, getCredentials: list([LONG_LOGIN]) }, tabUrl: LONG_LOGIN.url, size: { width: 180, height: 380 }, run: click(".totp-circle") },
  { name: "ext-popup-search-empty", page: "popup.html", replies: { ...READY, searchEntries: list([]) }, size: POPUP, run: async (page) => { await page.locator("#vault-search").fill("missing"); } },
  { name: "ext-popup-person-address-picker", page: "popup.html", replies: READY, size: POPUP, run: async (page) => {
    await category(7)(page);
    await click(".person-address-picker")(page);
    await page.locator("#list-header").waitFor();
  } },
  { name: "ext-popup-search", page: "popup.html", replies: READY, size: POPUP, run: async (page) => {
    await page.locator("#vault-search").fill("no");
    const rows = page.locator("#list .entry-row");
    await rows.first().filter({ hasText: "Google" }).waitFor();
    await checkRowHeights(rows);
  } },
  { name: "ext-popup-row-hover", page: "popup.html", replies: READY, size: POPUP, run: async (page) => { await page.locator(".credential-row").first().hover(); } },
  { name: "ext-popup-totp", page: "popup.html", replies: READY, size: POPUP, run: click(".totp-circle") },
  { name: "ext-popup-add-menu", page: "popup.html", replies: READY, size: POPUP, run: click("#add-entry-btn") },
  { name: "ext-popup-more-menu", page: "popup.html", replies: READY, size: POPUP, run: click("#more-menu-btn") },
  { name: "ext-popup-empty", page: "popup.html", replies: { ...READY, getCredentials: list([]) }, size: POPUP },
  { name: "ext-popup-social", page: "popup.html", replies: { ...READY, getSocialSignIn: { type: "socialSignIn", enabled: true, provider: null, host: null, unconfirmed: { provider: "google", host: "github.com", at: Date.now() } } }, size: POPUP, run: async (page) => {
    await page.locator("#site-social-sign-in-actions").waitFor();
  } },
  { name: "ext-popup-locked", page: "popup.html", replies: LOCKED, size: POPUP },
  { name: "ext-popup-locked-touch-id", page: "popup.html", replies: { ...LOCKED, getUnlockOptions: { ...READY.getUnlockOptions, deviceUnlock: true, touchId: true } }, size: POPUP },
  { name: "ext-popup-wrong-password", page: "popup.html", replies: { ...LOCKED, unlockWithPassword: { type: "wrongPassword" } }, size: POPUP, run: enterPassword },
  { name: "ext-popup-backoff", page: "popup.html", replies: { ...LOCKED, unlockWithPassword: { type: "unlockThrottled", retryAfterSecs: 25 } }, size: POPUP, run: enterPassword },
  { name: "ext-popup-hosted-approval", page: "popup.html", size: POPUP, ...hosted("shop.oakpine.example:8443", ["pay.processor.example:9443"]), run: hostedApproval },
  { name: "ext-popup-hosted-approval-long", page: "popup.html", size: POPUP, ...hosted(LONG_SHOP, [LONG_PROCESSOR], [
    { ...CARDS.cards[0], holder: LONG_USER }, ...CARDS.cards.slice(1),
  ]), run: hostedApproval },
  { name: "ext-popup-hosted-via", page: "popup.html", size: POPUP,
    ...hosted(LONG_SHOP, [LONG_PROCESSOR], CARDS.cards, ["checkout.widgets.example", "frames.long-checkout-name-for-international-orders.example:7443"]), run: async (page) => {
      await hostedApproval(page);
      if (await page.locator("#hosted-card-hosts .hosted-card-via").count() !== 2) throw new Error("The approval does not name every intermediate frame");
    } },
  { name: "ext-popup-hosted-narrow", page: "popup.html", size: { width: 180, height: 480 },
    ...hosted(LONG_SHOP, [LONG_PROCESSOR]), run: hostedApproval },
  { name: "ext-popup-hosted-recipients", page: "popup.html", size: POPUP, ...hosted(LONG_SHOP, [LONG_PROCESSOR, "backup.processor.example"]), run: async (page) => {
    await click("#hosted-card-open")(page);
    await page.locator(".hosted-card-recipient").first().waitFor();
  } },
  { name: "ext-popup-save", page: "popup.html", size: POPUP, replies: prompt("saveLogin", { username: LONG_USER, origin: `https://${LONG_SHOP}` }) },
  { name: "ext-popup-update", page: "popup.html", size: POPUP, replies: prompt("saveLogin", { updatePassword: true, username: LONG_USER, origin: `https://${LONG_SHOP}` }) },
  { name: "ext-popup-generator-offer", page: "popup.html", size: POPUP, replies: { ...READY, queryNewPasswordField: { hasNewPasswordField: true } } },
  { name: "ext-popup-unpaired", page: "popup.html", replies: UNPAIRED, size: POPUP },
  { name: "ext-popup-app-not-running", page: "popup.html", replies: { ...READY, getCredentials: { type: "error", message: "app_not_running" }, listEntries: { type: "error", message: "app_not_running" }, getUnlockOptions: { type: "error", message: "app_not_running" } }, size: POPUP },
  { name: "ext-create-login", page: "create.html?type=Login", replies: READY, size: { width: 460, height: 640 } },
  { name: "ext-create-card", page: "create.html?type=Card", replies: READY, size: { width: 460, height: 640 } },
  { name: "ext-create-notes", page: "create.html?type=Notes", replies: READY, size: { width: 460, height: 640 } },
  { name: "ext-generator", page: "generator.html", replies: READY, size: { width: 460, height: 720 } },
  { name: "ext-generator-history", page: "generator.html", replies: READY, size: { width: 460, height: 720 }, run: click(".history-link") },
  { name: "ext-prompt-save-login", page: "prompt.html?prompt=x1", replies: prompt("saveLogin", { label: "Oak & Pine Store", fields: [{ kind: "phone", label: "Mobile", value: "+46 8 555 010 22" }] }), size: { width: 420, height: 560 } },
  { name: "ext-prompt-save-totp", page: "prompt.html?prompt=x1", replies: prompt("saveTotp", { label: "GitHub", accounts: [{ id: "1", title: "GitHub", username: "nora.lindqvist" }, { id: "2", title: "GitHub (studio)", username: "nora@studio-maple.example" }] }), size: { width: 420, height: 560 } },
  { name: "ext-prompt-settings", page: "prompt.html?prompt=x1", replies: prompt("settings", {}), size: { width: 420, height: 560 } },
  ...["general", "security", "autofill", "notifications", "appearance"].map((section) => ({ name: `ext-options-${section}`, page: "app/app.html", replies: READY, size: { width: 900, height: 640 }, run: click(`[data-section="${section}"]`) })),
  { name: "ext-browser-check", page: "browser-check.html", replies: { ...READY, getBrowserManagerDiagnostics: { permissionState: "granted", reported: true, passwordSavingEnabled: true, extensionScanState: "complete", extensions: [] } }, size: { width: 760, height: 640 } },

  { name: "ext-field-icon", site: "login", replies: READY, size: SITE },
  { name: "ext-menu-login", site: "login", replies: READY, size: SITE, run: fieldKey("#u") },
  { name: "ext-menu-login-hover", site: "login", replies: READY, size: SITE, run: async (page) => { await fieldKey("#u")(page); await page.waitForTimeout(200); const box = await page.locator("#u").boundingBox(); await page.mouse.move(box.x + 120, box.y + box.height + 34); } },
  { name: "ext-menu-login-locked", site: "login", replies: LOCKED, size: SITE, run: fieldKey("#u") },
  { name: "ext-menu-login-unpaired", site: "login", replies: UNPAIRED, size: SITE, run: fieldKey("#u") },
  { name: "ext-menu-login-empty", site: "login", replies: { ...READY, getCredentials: list([]) }, size: SITE, run: fieldKey("#u") },
  { name: "ext-menu-identity", site: "register", replies: READY, size: SITE, run: fieldKey("#g") },
  { name: "ext-menu-new-password", site: "register", replies: { ...READY, getCredentials: list([]) }, size: SITE, run: fieldKey("#p") },
  { name: "ext-menu-card", site: "checkout", replies: READY, size: SITE, run: fieldKey("#n") },

  { name: "ext-sheet-passkey-get", site: "login", replies: READY, size: SITE, run: sheet("mypassPasskeySheet", passkey({})) },
  { name: "ext-sheet-passkey-choose", site: "login", replies: READY, size: SITE, run: sheet("mypassPasskeySheet", passkey({ matches: [{ id: "1", title: "Oak & Pine Store", username: "nora@lindqvist.example" }, { id: "2", title: "oakpine.example", username: "studio@maple.example" }] })) },
  { name: "ext-sheet-passkey-create", site: "login", replies: READY, size: SITE, run: sheet("mypassPasskeySheet", passkey({ kind: "create", matches: [] })) },
  { name: "ext-sheet-autofill-offer", site: "login", replies: READY, size: SITE, run: sheet("mypassAutofillOfferSheet", { sheetId: "s2", origin: SHOP, pageUrl: `${SHOP}/login`, hostname: "shop.oakpine.example", rows: [{ selectionId: "1", title: "Oak & Pine Store", username: "nora@lindqvist.example" }, { selectionId: "2", title: "oakpine.example", username: "nora.lindqvist@mail.example" }] }) },
  { name: "ext-sheet-card-save", site: "checkout", replies: READY, size: SITE, run: sheet("mypassCardSaveSheet", { cardId: "s3", brand: "Visa", last4: "4242", expiry: "09/28" }) },
  { name: "ext-menu-login-many", site: "login", replies: { ...READY, getCredentials: list(MANY_LOGINS) }, size: SITE, run: fieldKey("#u") },
  { name: "ext-sheet-login-save", site: "login", replies: READY, size: SITE, run: sheet("mypassLoginSaveSheet", { sheetId: "login-save", operation: "save", username: LONG_USER, host: LONG_SHOP }) },
  { name: "ext-sheet-login-update", site: "login", replies: READY, size: SITE, run: sheet("mypassLoginSaveSheet", { sheetId: "login-update", operation: "update", username: LONG_USER, host: LONG_SHOP }) },
  { name: "ext-sheet-passkey-long", site: "login", replies: READY, size: SITE, reducedMotion: "reduce", run: sheet("mypassPasskeySheet", passkey({
    matches: [{ id: "1", title: LONG_TITLE, username: LONG_USER }],
  })) },
  { name: "ext-sheet-autofill-long", site: "login", replies: READY, size: SITE, run: sheet("mypassAutofillOfferSheet", {
    sheetId: "offer-long", origin: SHOP, pageUrl: `${SHOP}/login`, hostname: LONG_SHOP,
    rows: [{ selectionId: "1", title: LONG_TITLE, username: LONG_USER }],
  }) },
  { name: "ext-sheet-social-save", site: "login", replies: READY, size: SITE, run: sheet("mypassSocialSaveSheet", { cardId: "s4", pageUrl: `${SHOP}/login`, origin: SHOP, host: "shop.oakpine.example", provider: "google" }) },
];

export const extensionShots = [
  ...englishShots,
  ...englishShots.map((shot) => ({ ...shot, name: `${shot.name}-de`, language: "de" })),
];
