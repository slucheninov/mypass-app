// The extension's screenshots: its real pages and content scripts on stubbed chrome APIs. `page` is
// a file of extension/, `site` a page of the invented shop below with the content scripts loaded.
const POPUP = { width: 400, height: 600 };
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
const LOCKED = { ...READY, getCredentials: { type: "locked" }, listEntries: { type: "locked" }, searchEntries: { type: "locked" }, getIdentityList: { type: "locked" }, getIdentitySuggestions: { type: "locked" }, getCardSuggestions: { type: "locked" } };
const UNPAIRED = { ...READY, getCredentials: { type: "pairingRequired" }, listEntries: { type: "pairingRequired" }, searchEntries: { type: "pairingRequired" } };
const prompt = (kind, extra) => ({ ...READY, getPrompt: { type: "prompt", prompt: { id: "x1", kind, origin: "https://shop.oakpine.example", state: "ready", expiresAt: Date.now() + 100_000, username: "nora@lindqvist.example", accounts: [], ...extra } } });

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
/** Clicks the MyPass key inside a field: it sits at the field's right edge in a closed shadow root. */
const fieldKey = (selector) => async (page) => {
  const input = page.locator(selector);
  const box = await input.boundingBox();
  await page.mouse.click(box.x + box.width - 20, box.y + box.height / 2);
};
/** Mounts one of the page sheets with its real controller, as its content script would. */
const sheet = (global, model) => (page) => page.evaluate(([name, value]) => {
  const controller = window[name].createController({ document, send: async () => ({ type: "ok" }), onObservationChanged: () => {} });
  const deadline = Date.now() + 60_000;
  if (!controller.show({ ...value, deadlineMs: deadline, approvalCutoffMs: deadline - 5_000 })) throw new Error(`${name} refused the model`);
}, [global, model]);
const SHOP = "https://shop.oakpine.example";
const passkey = (extra) => ({ kind: "get", requestId: 7, sheetId: "s1", originUrl: SHOP, rpId: "oakpine.example", matches: [{ id: "1", title: "Oak & Pine Store", username: "nora@lindqvist.example" }], ...extra });

export const extensionShots = [
  { name: "ext-popup-site", page: "popup.html", replies: READY, size: POPUP },
  { name: "ext-popup-category-menu", page: "popup.html", replies: READY, size: POPUP, run: click("#category-btn") },
  { name: "ext-popup-list-all", page: "popup.html", replies: READY, size: POPUP, run: async (page) => { await click("#category-btn")(page); await page.locator("#category-menu >> text=/^All/").first().click(); } },
  { name: "ext-popup-people", page: "popup.html", replies: READY, size: POPUP, run: async (page) => { await click("#category-btn")(page); await page.locator("#category-menu >> text=/address/i").first().click(); } },
  { name: "ext-popup-search", page: "popup.html", replies: READY, size: POPUP, run: async (page) => { await page.locator("#vault-search").fill("no"); } },
  { name: "ext-popup-row-hover", page: "popup.html", replies: READY, size: POPUP, run: async (page) => { await page.locator(".credential-row").first().hover(); } },
  { name: "ext-popup-totp", page: "popup.html", replies: READY, size: POPUP, run: click(".totp-circle") },
  { name: "ext-popup-add-menu", page: "popup.html", replies: READY, size: POPUP, run: click("#add-entry-btn") },
  { name: "ext-popup-more-menu", page: "popup.html", replies: READY, size: POPUP, run: click("#more-menu-btn") },
  { name: "ext-popup-empty", page: "popup.html", replies: { ...READY, getCredentials: list([]) }, size: POPUP },
  { name: "ext-popup-social", page: "popup.html", replies: { ...READY, getSocialSignIn: { type: "socialSignIn", enabled: true, provider: null, host: null, unconfirmed: { provider: "google", host: "github.com", at: Date.now() } } }, size: POPUP },
  { name: "ext-popup-locked", page: "popup.html", replies: LOCKED, size: POPUP },
  { name: "ext-popup-locked-touch-id", page: "popup.html", replies: { ...LOCKED, getUnlockOptions: { ...READY.getUnlockOptions, deviceUnlock: true, touchId: true } }, size: POPUP },
  { name: "ext-popup-unpaired", page: "popup.html", replies: UNPAIRED, size: POPUP },
  { name: "ext-popup-app-not-running", page: "popup.html", replies: { ...READY, getCredentials: { type: "error", message: "app_not_running" }, listEntries: { type: "error", message: "app_not_running" }, getUnlockOptions: { type: "error", message: "app_not_running" } }, size: POPUP },
  { name: "ext-create-login", page: "create.html?type=Login", replies: READY, size: { width: 460, height: 640 } },
  { name: "ext-create-card", page: "create.html?type=Card", replies: READY, size: { width: 460, height: 640 } },
  { name: "ext-create-notes", page: "create.html?type=Notes", replies: READY, size: { width: 460, height: 640 } },
  { name: "ext-generator", page: "generator.html", replies: READY, size: { width: 460, height: 720 } },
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
  { name: "ext-sheet-social-save", site: "login", replies: READY, size: SITE, run: sheet("mypassSocialSaveSheet", { cardId: "s4", pageUrl: `${SHOP}/login`, origin: SHOP, host: "shop.oakpine.example", provider: "google" }) },
];
