const NATIVE_HOST_NAME = "com.mypass.chromehost";
const PAIRING_STORAGE_KEY = "pairingSecret";
const PAIRING_STARTED_AT_KEY = "pairingStartedAt";
let pendingPairingStart = null;
// The entry kinds `openApp` may ask the app's main window to start (`newEntry`).
const OPEN_APP_NEW_ENTRY_KINDS = Object.freeze(["Address", "Files"]);

const knownTypes = [
  "getCredentials", "getFavorites", "listEntries", "searchEntries", "createEntry", "addEntryIdentifier",
  "fillCredential", "getTotp", "proposeSaveLogin", "proposeSaveTotp",
  "startPairing", "completePairing", "requestUnlock",
  "getPasskeyProxyStatus", "setPasskeyProxyEnabled", "passkeyCreateConfirm", "passkeyGetApprove",
  "generatePassword", "unlockWithPassword", "unlockWithDevice", "getUnlockOptions"
];

const ACTION_ICON_PATHS = Object.fromEntries(
  ["unlocked", "locked"].map((state) => [
    state,
    Object.fromEntries([16, 32, 48, 128].map((size) => [
      size, `icons/icon${state === "locked" ? "-locked" : ""}${size}.png`,
    ])),
  ]),
);
const UNREACHABLE_ICON_ERRORS = ["app_not_running", "connection_unavailable", "native_host_not_found"];
const POPUP_UNLOCK_TYPES = ["unlockWithPassword", "unlockWithDevice", "getUnlockOptions"];
const CARD_UNLOCKED_RESPONSES = ["cardStatus", "cardList", "card", "cardSaved", "cardAlreadySaved"];
let lastActionIcon = null;

function iconStateForResponse(response) {
  switch (response?.type) {
    case "locked":
    case "pairingRequired":
      return "locked";
    case "unlocked":
    case "unlockNotNeeded":
    case "credentialList":
      return "unlocked";
    case "passkeyProxyStatus":
      return response.unlocked && response.paired ? "unlocked" : "locked";
    case "error":
      if (nativeConnectionUnavailable(response)) return "locked";
  }
  return null;
}

function nativeConnectionUnavailable(response) {
  return response?.type === "error"
    && (UNREACHABLE_ICON_ERRORS.includes(response.code) || UNREACHABLE_ICON_ERRORS.includes(response.message));
}

function socialSignInVaultState(message, response) {
  if (message.type === "lockVault" && response.type === "ok") return "locked";
  // pairingRequired and paired:false leave the lock state alone. Replay requires pairing.
  switch (response.type) {
    case "locked":
      return "locked";
    case "unlocked":
    case "unlockNotNeeded":
    case "credentialList":
      return "unlocked";
    case "passkeyProxyStatus":
      if (response.paired && typeof response.unlocked === "boolean") {
        return response.unlocked ? "unlocked" : "locked";
      }
  }
  return null;
}

async function applyActionIcon(state) {
  if (state === null || state === lastActionIcon || !chrome.action?.setIcon) return;
  lastActionIcon = state;
  try {
    await chrome.action.setIcon({ path: ACTION_ICON_PATHS[state] });
  } catch (_) {
    if (lastActionIcon === state) lastActionIcon = null;
  }
}

function resetActionIconStateForTests() {
  lastActionIcon = null;
}

const PASSKEY_WATCHDOG_MS = 120000;
const PASSKEY_APPROVAL_WINDOW_MS = 100000;
// A 60 s OS presence prompt plus relay/cleanup budget must fit before Chrome's 180 s
// ceremony deadline. Late popup consent fails closed without starting an OS prompt.
const PASSKEY_PRESENCE_BUDGET_MS = 75000;
function passkeyPresenceDeadlineFits(pending, now = Date.now()) {
  return Number.isFinite(pending.startedAt) && now >= pending.startedAt
    && now <= pending.startedAt + PASSKEY_APPROVAL_WINDOW_MS;
}
const PASSKEY_WATCHDOG_ALARM = "passkeyCeremonyWatchdog";
const PASSKEY_WATCHDOG_MAX_DEFERRALS = 3;
const PASSKEY_REFRESH_ALARM = "passkeyProxyRefresh";
let proxyRefresh = null;
// Last boolean unlock reading in this worker. null means none yet, so the
// first poll after a worker start does not count as an unlock.
let vaultWasUnlocked = null;
let passkeyStateQueue = Promise.resolve();
let proxyOperationQueue = Promise.resolve();

function withPasskeyState(operation) {
  const result = passkeyStateQueue.then(operation);
  passkeyStateQueue = result.catch(() => {});
  return result;
}

function withProxyOperation(operation) {
  const result = proxyOperationQueue.then(operation);
  proxyOperationQueue = result.catch(() => {});
  return result;
}
const dispatchingPasskeys = new Set();
const cancelledPasskeys = new Set();
const settlingPasskeys = new Map();
const PENDING_KEY = "pendingPasskeyCeremony";
const PASSKEY_FAILURE_KEY = "lastPasskeyFailure";
const PASSKEY_ENABLED_KEY = "passkeyProxyEnabled";
const GENERATED_HISTORY_KEY = "generatedPasswordHistory";
let localHistoryMigration = null;
const PENDING_OPEN_FILL_KEY = "pendingOpenFill";
const PENDING_OPEN_FILL_TTL_MS = 20000;

function detectBrowserName() {
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const brand = brands.find((b) => b.brand && b.brand !== "Chromium" && !/Not.?A.?Brand/i.test(b.brand));
  return brand ? brand.brand : "Chromium browser";
}

function attachPairingField(message, pairingSecret) {
  if (!pairingSecret) return message;
  return { ...message, pairing: pairingSecret };
}

function persistPairingResponse(response) {
  return new Promise((resolve) => {
    if (response && response.type === "paired" && response.secret) {
      chrome.storage.local.set({ [PAIRING_STORAGE_KEY]: response.secret }, resolve);
    } else {
      resolve();
    }
  });
}

function clearStaleSecretOnPairingRequired(response, previousSecret) {
  return new Promise((resolve) => {
    if (response && response.type === "pairingRequired" && previousSecret) {
      chrome.storage.local.remove(PAIRING_STORAGE_KEY, resolve);
    } else {
      resolve();
    }
  });
}

function readPairingSecret() {
  return new Promise((resolve) => {
    chrome.storage.local.get(PAIRING_STORAGE_KEY, (result) => {
      resolve(result[PAIRING_STORAGE_KEY] || null);
    });
  });
}

function sendNativeMessage(message, offerCurrent) {
  const offerRevision = autofillOfferRevision;
  const codeRevision = automaticCodes.revision();
  const requestId = ++socialSignInNativeRequestId;
  const lockRevision = socialSignInLockRevision;
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, message, (response) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError || !response) {
        // A host exit or a broken loopback connection does not mean the app is
        // absent. Only Chrome's explicit missing-host error proves setup is missing.
        // Keep raw runtime errors out of replies; they can contain local paths.
        const code = runtimeError && /^Specified native messaging host not found\.?$/i.test(runtimeError.message || "")
          ? "native_host_not_found" : "connection_unavailable";
        response = { type: "error", code, message: code };
      }
      automaticCodes.adopt(response, codeRevision);
      if (response.type === "locked" || response.type === "pairingRequired" || nativeConnectionUnavailable(response)
        || (message.type === "lockVault" && response.type === "ok")
        || (response.type === "passkeyProxyStatus" && message.type === "getPasskeyProxyStatus"
          && (response.unlocked !== true || response.paired !== true))) automaticCodes.clear();
      // The native refusal revokes requests made under this pairing even if local key
      // removal fails or has not yet fired a storage change.
      if (response.type === "pairingRequired" && message.pairing) revokeCardAuthorization();
      observeSocialSaveCardAvailability(message, response);
      observeAutofillOfferState(message, response, requestId, offerRevision, offerCurrent);
      const state = message.type === "lockVault" && response.type === "ok"
        ? "locked" : iconStateForResponse(response);
      const vaultState = socialSignInVaultState(message, response);
      if (vaultState === "locked" || response.type === "pairingRequired") revokeLoginUpdates();
      const cardVaultState = vaultState ?? (CARD_UNLOCKED_RESPONSES.includes(response.type) ? "unlocked" : null);
      const cardLock = cardVaultState === "unlocked" && lockRevision !== socialSignInLockRevision
        ? undefined : notePaymentCardLockState(cardVaultState);
      // An unlocked reply can predate a lock or transport pause observed while it was in flight.
      if (vaultState === "unlocked" && lockRevision !== socialSignInLockRevision) {
        resolve(response);
        return;
      }
      // Apply the setting before an unlocked status can start replaying confirmations.
      const setting = noteSocialSignInSetting(response, requestId);
      void applyActionIcon(state);
      const lock = noteSocialSignInLockState(vaultState);
      Promise.allSettled([setting, lock, cardLock]).then(() => resolve(response));
    });
  });
}

async function sendNativeMessageWithPairing(message, beforeSend, offerCurrent) {
  const pairingSecret = await readPairingSecret();
  const blocked = beforeSend?.(pairingSecret);
  if (blocked?.then) {
    const reply = await blocked;
    if (reply) return reply;
  }
  else if (blocked) return blocked;
  if (offerCurrent?.() === false) return OFFER_UNAVAILABLE;
  return sendPairedNativeMessage(message, pairingSecret, offerCurrent);
}

async function sendPairedNativeMessage(message, pairingSecret, offerCurrent) {
  const enriched = attachPairingField(message, pairingSecret);
  const response = await sendNativeMessage(enriched, offerCurrent);
  await clearStaleSecretOnPairingRequired(response, pairingSecret);
  await persistPairingResponse(response);
  return response;
}

function startBrowserPairing() {
  if (pendingPairingStart) return pendingPairingStart;
  const startedAt = Date.now();
  pendingPairingStart = sendNativeMessage({ type: "startPairing", browser: detectBrowserName() })
    .then(async (response) => {
      // The MyPass window can take focus before the popup receives this response.
      if (response?.type === "pairingStarted") await sessionSetValue(PAIRING_STARTED_AT_KEY, startedAt);
      return response;
    })
    .finally(() => { pendingPairingStart = null; });
  return pendingPairingStart;
}

async function sendPairingCompletion(message) {
  const response = await sendNativeMessage(message);
  await persistPairingResponse(response);
  return response;
}

// hostnameMatches lives in shared/url-match.js, the same function content.js
// uses before it writes into the page. background-loader.js importScripts that
// file before this one, so in the service worker the function is already a
// global. Node tests require this file directly and take the require branch.
// The result stays on `urlMatch`: a top-level binding named hostnameMatches
// here would collide with the function importScripts already declared.
const urlMatch = typeof require === 'function'
  ? require('./shared/url-match.js')
  : globalThis;

// password-generator.js is importScripts'd before this file. The binding stays
// on this object: a top-level name such as generateRandomPassword here would
// collide with the function that script already declared.
const passwordGenerator = typeof require === 'function'
  ? require('./shared/password-generator.js')
  : globalThis;

// security-watch.js is importScripts'd before this file. The bag name stays
// unqualified: a second top-level const of a function from that file would
// collide with the var the classic script already declared.
const securityWatch = typeof require === 'function'
  ? require('./shared/security-watch.js')
  : mypassSecurityWatch;

// notification-settings.js is importScripts'd before this file. The bag name
// stays unqualified so it does not collide with the var that script declared.
const notificationSettings = typeof require === 'function'
  ? require('./shared/notification-settings.js')
  : mypassNotificationSettings;

// autofill-settings.js and prompt-record.js are importScripts'd before this file; the bag names
// stay unqualified so they do not collide with the vars those scripts declared.
const autofillSettings = typeof require === 'function'
  ? require('./shared/autofill-settings.js')
  : mypassAutofillSettings;
const promptRecords = typeof require === 'function'
  ? require('./shared/prompt-record.js')
  : mypassPromptRecord;
// social-sign-in.js is importScripts'd before this file as well.
const socialSignIn = typeof require === 'function'
  ? require('./shared/social-sign-in.js')
  : mypassSocialSignIn;
// i18n.js is importScripts'd first too; user-visible text is looked up when it is shown, so the
// browser UI language applies.
const i18n = typeof require === 'function' ? require('./shared/i18n.js') : mypassI18n;
const paymentCard = typeof require === 'function' ? require('./shared/payment-card.js') : mypassPaymentCard;
const automaticCodes = (typeof require === 'function' ? require('./shared/automatic-code.js') : mypassAutomaticCode)
  .createStore({ enabled: () => autofillSettingOn("fillOneTimeCodes"), sameSite: paymentCard.mayShareSite });

// Pure decision function so the branch selection is unit-testable without a chrome.tabs
// mock. `manifest.json` grants only `activeTab` (no `host_permissions`), and Chrome only
// grants activeTab after a gesture on the extension itself (toolbar icon, context menu,
// command) — a click on the inline in-page icon does NOT count. That left the old
// chrome.tabs.query({active:true}) path reading an empty activeTab.url on a fresh page,
// so hostnameMatches always failed and nothing filled, until some other gesture (e.g.
// opening the popup) granted activeTab for that tab.
//
// `sender.tab` and `sender.url` on a chrome.runtime.onMessage sender are populated by
// Chrome for any message from a content script's own execution context, with NO
// permission grant required — that's independent of activeTab entirely. So when the
// request came from a content script we already know, with certainty, which tab and
// which origin asked, and chrome.tabs.query/tab.url are not needed at all.
//
// Returns:
//   null                     — no sender.tab (e.g. the popup): caller must fall back to
//                               the chrome.tabs.query({active:true}) path, which works
//                               there because opening the popup granted activeTab.
//   { tabId, ok: true }      — content-script sender, origin verified, safe to target.
//   { tabId, ok: false }     — content-script sender, but requestUrl's host does not
//                               match sender.url's host (or sender.url is empty/absent) —
//                               reject outright, do NOT fall back to the active tab.
function resolveSenderFillTarget(sender, requestUrl) {
  if (!sender || !sender.tab || sender.tab.id === undefined) return null;
  return { tabId: sender.tab.id, ok: urlMatch.fillTargetMatches(requestUrl, sender.url) };
}

function buildApplyFillMessage(credentialResponse, requestUrl) {
  const message = {
    type: "applyFill",
    username: credentialResponse.username,
    password: credentialResponse.password,
    totp: credentialResponse.totp || null,
    url: requestUrl
  };
  // A generated password must land in the page's NEW-password field, never wherever
  // content.js's fallback happens to look first. Without this flag a popup-originated
  // fill has no pending click target, so applyFill resolved its destination with
  // findLoginForm() — the first visible password input in document order — and wrote the
  // new secret over the CURRENT-password box on a change-password form. The popup
  // correctly detected the new-password field in order to offer the button at all, then
  // discarded that knowledge before the fill. The flag rides on the message rather than
  // being threaded through relayFillToActiveTab/sendApplyFill/sendApplyFillToSender as a
  // fourth argument, because it is a property of WHAT is being filled, not of how it is
  // being delivered — and the response type already says which.
  if (credentialResponse.type === "generatedPassword") {
    message.fillTarget = "newPassword";
  }
  return message;
}

// The popup branch. The popup has no sender.frameId/documentId of its own, but it is
// always acting on the top-level document of the active tab — that is the only page it
// can show entries for — so delivery is scoped to frameId 0.
//
// This is NOT cosmetic. Before content_scripts gained `all_frames: true`, only the top
// frame ran content.js, so only the top frame had an applyFill listener and the 3-arg
// (unscoped) call was a broadcast with exactly one possible recipient. With all_frames
// EVERY frame has that listener: a tab-wide broadcast hands the decrypted password to
// every subframe at once. A subframe sharing the top page's hostname passes content.js's
// hostnameMatches check (hostnameMatches compares hostname only; the fill path uses fillTargetMatches, an https page with the message's scheme, port ignored), has no
// pending fill target, and falls through to findLoginForm()/findOtpField(), writing the
// password into a field the user never chose. frameId: 0 keeps the credential in the one
// document the popup was actually acting on.
function sendApplyFill(tabId, credentialResponse, requestUrl) {
  chrome.tabs.sendMessage(
    tabId,
    buildApplyFillMessage(credentialResponse, requestUrl),
    { frameId: 0 },
    () => {
      if (chrome.runtime.lastError) {
        console.warn("MyPass: applyFill delivery failed — " + chrome.runtime.lastError.message);
      }
    }
  );
}

// Scopes delivery to the exact frame/document that sent the fillCredential request,
// rather than the tab as a whole. This closes a TOCTOU window: sender.tab.id/sender.url
// are captured when the request arrives, but delivery happens after an async
// native-messaging round-trip, during which the tab can navigate to a different
// (possibly attacker) origin. Without frameId/documentId, chrome.tabs.sendMessage would
// broadcast tab-wide and land in whatever document now occupies that tab. documentId is
// what actually closes the hole: a navigated document gets a fresh documentId, so a
// stale delivery targets a document that no longer exists and simply fails — the
// resulting chrome.runtime.lastError is the SUCCESS case for this guard, not a delivery
// bug. frameId additionally stops the tab-wide broadcast to other frames in the same
// tab. Both options require Chrome 106+; manifest.json pins minimum_chrome_version 127,
// so no version guard is needed. Only used on the sender (content-script) branch — the
// popup branch has no sender.frameId/documentId and scopes to frameId 0 instead, see
// sendApplyFill above.
function sendApplyFillToSender(tabId, sender, credentialResponse, requestUrl, correlation, step) {
  const credential = credentialResponse.type === "credential";
  const completeFill = credential ? automaticCodes.beginFill(tabId, sender.frameId) : null;
  const target = { frameId: sender.frameId, documentId: sender.documentId };
  const codeRevision = automaticCodes.revision();
  const loginEpoch = loginUpdateEpoch;
  const selectedAt = Date.now();
  const message = { ...buildApplyFillMessage(credentialResponse, requestUrl), ...correlation };
  chrome.tabs.sendMessage(
    tabId,
    message,
    target,
    async (result) => {
      const deliveryError = chrome.runtime.lastError;
      if (deliveryError && !correlation?.autofillOfferId) {
        // Expected whenever the tab navigated away between request and delivery: the
        // targeted document no longer exists, so Chrome correctly drops the message
        // instead of letting it land in whatever document replaced it.
        console.warn(
          "MyPass: applyFill delivery to sender document skipped (tab likely navigated away) — " +
          deliveryError.message
        );
      }
      if (!completeFill) return;
      if (deliveryError || !result) { completeFill(); return; }
      if (step && result.usernameWritten === true && inlineLoginSteps.get(tabId) === step) step.filled = true;
      if (sender.frameId === 0 && (!step || inlineLoginSteps.get(tabId) === step)
        && (result.usernameWritten === true || result.passwordWritten === true)
        && typeof credentialResponse.id === "string" && loginEpoch === loginUpdateEpoch
        && selectedAt >= (recentlyFilledLogins.get(tabId)?.at ?? 0)) {
        setRecentLoginRecord(recentlyFilledLogins, tabId,
          { id: credentialResponse.id, url: sender.url || requestUrl, at: selectedAt,
            documentId: sender.documentId, inlineRequestId: correlation?.inlineRequestId }, INLINE_LOGIN_STEP_MS);
      }
      if (result.passwordWritten !== true || codeRevision !== automaticCodes.revision()) { completeFill(); return; }
      const live = await currentCodeDocument({ ...sender, tab: { id: tabId }, url: sender.url || requestUrl });
      if (!completeFill() || !live || codeRevision !== automaticCodes.revision()) return;
      if (await automaticCodes.arm(tabId, credentialResponse, requestUrl, sender.frameId)) {
        chrome.tabs.sendMessage(tabId, { type: "automaticCodeReady" }, target, () => { void chrome.runtime.lastError; });
      }
    }
  );
}

function readGeneratorSettings() {
  return new Promise((resolve) => {
    const fallback = passwordGenerator.defaultGeneratorSettings();
    if (!chrome.storage || !chrome.storage.local) {
      resolve(fallback);
      return;
    }
    chrome.storage.local.get([passwordGenerator.GENERATOR_SETTINGS_KEY], (stored) => {
      resolve(passwordGenerator.normalizeGeneratorSettings(stored && stored[passwordGenerator.GENERATOR_SETTINGS_KEY]));
    });
  });
}

function readSecuritySettings() {
  return new Promise((resolve) => {
    const fallback = securityWatch.defaultSecuritySettings();
    if (!chrome.storage || !chrome.storage.local) {
      resolve(fallback);
      return;
    }
    chrome.storage.local.get([securityWatch.SECURITY_SETTINGS_KEY], (stored) => {
      resolve(securityWatch.normalizeSecuritySettings(stored && stored[securityWatch.SECURITY_SETTINGS_KEY]));
    });
  });
}

function readNotificationSettings() {
  return new Promise((resolve) => {
    const fallback = notificationSettings.defaultNotificationSettings();
    if (!chrome.storage || !chrome.storage.local) {
      resolve(fallback);
      return;
    }
    chrome.storage.local.get([notificationSettings.NOTIFICATION_SETTINGS_KEY], (stored) => {
      resolve(notificationSettings.normalizeNotificationSettings(
        stored && stored[notificationSettings.NOTIFICATION_SETTINGS_KEY]
      ));
    });
  });
}

function readSecurityWatches() {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.session) {
      resolve([]);
      return;
    }
    chrome.storage.session.get([securityWatch.SECURITY_WATCH_KEY], (stored) => {
      const watches = stored && stored[securityWatch.SECURITY_WATCH_KEY];
      resolve(Array.isArray(watches) ? watches : []);
    });
  });
}

function writeSecurityWatches(watches) {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.session) {
      resolve();
      return;
    }
    const area = chrome.storage.session;
    const done = () => resolve();
    if (!watches || !watches.length) {
      area.remove([securityWatch.SECURITY_WATCH_KEY], done);
      return;
    }
    area.set({ [securityWatch.SECURITY_WATCH_KEY]: watches }, done);
  });
}

function noteFilledCredential(response, requestUrl) {
  return readSecurityWatches().then((watches) => {
    return writeSecurityWatches(securityWatch.rememberFilledCredential(watches, response, requestUrl, Date.now()));
  });
}

function deliverGeneratedOrFilled(message, sender, sendResponse, response, preview, step, popupTarget) {
  const recorded = response && response.type === "generatedPassword"
    ? rememberGeneratedPassword(response.password, (message && message.url) || "")
    : message && message.type === "fillCredential" && response && response.type === "credential"
      ? noteFilledCredential(response, message.url)
      : Promise.resolve();
  recorded.then(() => {
    if (message.type === "fillCredential" && response && response.type === "credential") {
      if (message.codeOnly === true) automaticCodes.forget(response);
      relayFillToActiveTab(response, message.url, sender, message.inlineRequestId, step, popupTarget);
      sendResponse(stripCredentialSecrets(response));
      return;
    }
    // A generator window is an extension page: no sender.tab, same as the popup.
    // preview returns the password and does not type it into the page. A content
    // script always has sender.tab, so this branch never runs for it and preview
    // cannot turn a page request into a copy of the secret beyond the fill that
    // script already performs itself.
    if (message.type === "generatePassword" && response && response.type === "generatedPassword" && !(sender && sender.tab)) {
      if (preview) {
        sendResponse(response);
        return;
      }
      relayFillToActiveTab(response, message.url, sender);
      sendResponse(stripCredentialSecrets(response));
      return;
    }
    sendResponse(response);
  });
}

function rememberGeneratedPassword(password, pageUrl) {
  return migrateLocalPasswordHistory().then(() =>
    recordVaultPasswordHistory(password, pageUrl, Date.now())
  );
}

function recordVaultPasswordHistory(password, pageUrl, createdAt) {
  if (!password) return Promise.resolve({ type: "error" });
  return sendNativeMessageWithPairing({
    type: "recordGeneratedPassword",
    password: password,
    url: pageUrl || "",
    createdAt: createdAt
  }).catch(() => ({ type: "error" }));
}

function readLocalPasswordHistory() {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.local) {
      resolve([]);
      return;
    }
    chrome.storage.local.get([GENERATED_HISTORY_KEY], (stored) => {
      const history = stored && stored[GENERATED_HISTORY_KEY];
      resolve(Array.isArray(history) ? history : []);
    });
  });
}

function clearLocalPasswordHistory() {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.local) {
      resolve();
      return;
    }
    chrome.storage.local.remove([GENERATED_HISTORY_KEY], () => resolve());
  });
}

// Older builds kept generator history in the browser profile. Move that list into
// the vault once, oldest first, and leave it in place if the vault cannot take it yet.
function migrateLocalPasswordHistory() {
  if (!localHistoryMigration) {
    localHistoryMigration = migrateLocalPasswordHistoryOnce().finally(() => {
      localHistoryMigration = null;
    });
  }
  return localHistoryMigration;
}

async function migrateLocalPasswordHistoryOnce() {
  const local = await readLocalPasswordHistory();
  if (!local.length) return;
  const oldestFirst = local.slice().reverse();
  for (const entry of oldestFirst) {
    if (!entry || !entry.password) continue;
    const response = await recordVaultPasswordHistory(entry.password, entry.url || "", entry.createdAt || Date.now());
    if (!response || response.type !== "ok") return;
  }
  await clearLocalPasswordHistory();
}

function relayFillToActiveTab(credentialResponse, requestUrl, sender, inlineRequestId, step, popupTarget) {
  const senderTarget = resolveSenderFillTarget(sender, requestUrl);

  if (senderTarget) {
    // The request came from a content script — target it directly, no chrome.tabs.query
    // and no reliance on "the active tab is the tab that asked" (it might not be).
    if (!senderTarget.ok) {
      console.warn("MyPass: relayFillToActiveTab aborted — sender origin does not match request origin");
      return;
    }
    // Chrome treats an undefined optional property as absent, so
    // {frameId: undefined, documentId: undefined} would silently degrade
    // chrome.tabs.sendMessage back into the unscoped, tab-wide broadcast this scoping
    // exists to prevent — reaching the exact TOCTOU hole by omission rather than by
    // attack. A security guard must refuse rather than downgrade, so bail here rather
    // than let sendApplyFillToSender fall back to an unscoped send.
    if (!sender.documentId) {
      console.warn("MyPass: applyFill aborted — no documentId on the sender; refusing an unscoped tab-wide delivery");
      return;
    }
    sendApplyFillToSender(senderTarget.tabId, sender, credentialResponse, requestUrl, inlineRequestId === undefined ? undefined : { inlineRequestId }, step);
    return;
  }

  if (inlineRequestId !== undefined) return;
  if (popupTarget) {
    void popupCodeTarget(popupTarget.url, popupTarget.tab.id, popupTarget.documentId).then((current) => {
      if (current?.url === popupTarget.url) {
        sendApplyFillToSender(popupTarget.tab.id, current, credentialResponse, popupTarget.url, { exactPageUrl: true });
      }
    });
    return;
  }

  // No sender.tab — the request came from the popup, which has no content-script
  // sender info at all. Fall back to the original active-tab lookup; this only works
  // because opening the popup is itself the user gesture that granted activeTab.
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs[0];
    if (!activeTab || activeTab.id === undefined) return;

    // First line of defense: verify the active tab's origin matches the
    // request's origin BEFORE the secret-bearing message is ever sent to
    // that tab's content-script runtime. content.js's own fillTargetMatches
    // check stays in place too, as defense-in-depth — this only stops the
    // secret from being *delivered* to a mismatched tab in the first place.
    if (!urlMatch.fillTargetMatches(requestUrl, activeTab.url)) {
      console.warn("MyPass: relayFillToActiveTab aborted — active tab origin does not match request origin");
      return;
    }

    sendApplyFill(activeTab.id, credentialResponse, requestUrl);
  });
}

// Strips secret fields (username/password/totp) from a native-messaging
// response before it's handed back to whichever UI surface sent the
// fillCredential request (the popup). The popup only needs to know
// success/failure — the actual fill happens via relayFillToActiveTab's
// direct message to content.js, so the popup's JS runtime never needs to
// see the plaintext credential.
//
// The generatedPassword branch is the same rule applied to the same situation: once a
// popup-originated generate is relayed to the tab, the popup has no remaining use for
// the plaintext — it only closes itself — so it must not receive it either. It shipped
// once without this, with a test pinning the unstripped shape, because
// "relayFillToActiveTab is used here too" was read as parity with the fillCredential
// path when only half of that path was actually reused. A content-script-originated
// generatePassword is NOT stripped and must not be: nothing relays for it, the content
// script does the fill itself, and the caller in that case is the page-adjacent script
// that is about to type the secret into the field anyway.
function stripCredentialSecrets(response) {
  if (!response) return response;
  if (response.type === "credential") {
    return { type: "ok", message: response.message };
  }
  if (response.type === "generatedPassword") {
    return { type: "generatedPasswordFilled" };
  }
  return response;
}

// MV3 terminates the service worker after ~30 s idle, while the user has up to 120 s to
// confirm. Nothing about a pending ceremony may therefore live only in a module-scope
// Map or a setTimeout — both evaporate on termination, taking the "one ceremony at a
// time" guard and the watchdog with them. chrome.storage.session is the source of truth
// and chrome.alarms is the timer, because both survive a service-worker restart.
// Completion itself is safe either way: the proxy API is keyed on requestId, not on a
// callback we hold.
//
// Note: Chrome rewrites the page's requested timeout to 180 s, so this 120 s watchdog
// deliberately fires first and we control the failure mode.
function readPending() {
  return new Promise((resolve) => {
    chrome.storage.session.get([PENDING_KEY], (stored) => resolve((stored && stored[PENDING_KEY]) || null));
  });
}

function writePending(record) {
  return new Promise((resolve) => chrome.storage.session.set(
    { [PENDING_KEY]: record }, () => resolve(!chrome.runtime.lastError)
  ));
}

function clearPending() {
  return new Promise((resolve) => chrome.storage.session.remove([PENDING_KEY], () => resolve()));
}

function readPasskeyProxyEnabled() {
  return new Promise((resolve) => {
    chrome.storage.local.get([PASSKEY_ENABLED_KEY], (stored) => resolve(!!(stored && stored[PASSKEY_ENABLED_KEY])));
  });
}

function passkeyNotAllowedError(message) {
  return { name: "NotAllowedError", message };
}

// The proxy event carries only { requestId, requestDetailsJson } — no tab, no origin.
// Chrome puts the true origin inside the payload as a WebAuthn extension. Read it from
// there rather than guessing the initiating tab with chrome.tabs.query: a ceremony can
// start in a background tab, and originUrl feeds the app's domain-match gate.
function originFromRequestDetails(requestDetailsJson) {
  try {
    const details = JSON.parse(requestDetailsJson);
    const override = details && details.extensions && details.extensions.remoteDesktopClientOverride;
    return typeof override?.origin === "string" && override.origin ? override.origin : null;
  } catch (error) {
    return null;
  }
}

async function fetchPasskeyProxyStatus() {
  const status = await sendNativeMessageWithPairing({ type: "getPasskeyProxyStatus" });
  // sendNativeMessage resolves an {type:"error"} envelope rather than rejecting when the
  // host is unreachable, so testing the envelope is the real guard here.
  return status && status.type === "passkeyProxyStatus" ? status : null;
}

function writePasskeyProxyEnabledCache(enabled) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [PASSKEY_ENABLED_KEY]: !!enabled }, () => resolve());
  });
}

// The app is authoritative; the extension's local cache is only a mirror of the last
// known status. Every status fetch — not just the popup toggle — must resync both the
// cache and the actual attach/detach state, or the app's Settings toggle only takes
// effect after the next service-worker restart (the bug this closes).
async function observeVaultUnlock(status) {
  const decision = notificationSettings.noteVaultUnlock(vaultWasUnlocked, status && status.unlocked);
  vaultWasUnlocked = decision.previous;
  if (!decision.notify) return;
  try {
    const settings = await readNotificationSettings();
    if (!settings.vaultUnlocked) return;
    showBasicNotification("mypass-unlocked", i18n.t("notifyUnlocked"));
  } catch (_) {}
}

async function syncPasskeyProxyFromStatus(status) {
  await observeVaultUnlock(status);
  const result = { ...status, proxyState: "unavailable" };
  if (!chrome.webAuthenticationProxy || status.enabled === undefined) return result;
  await writePasskeyProxyEnabledCache(status.enabled);
  if (!status.enabled) {
    try {
      await chrome.webAuthenticationProxy.detach();
      result.proxyState = "disabled";
    } catch (_) { result.proxyState = "attachment-error"; }
  } else if (!status.paired) {
    result.proxyState = "unpaired";
  } else if (!status.unlocked || !status.attachAllowed) {
    result.proxyState = "locked";
  } else {
    try {
      await chrome.webAuthenticationProxy.attach();
      result.proxyState = "active";
    } catch (_) {
      // A checked preference is not proof of interception. Another extension can own
      // the proxy, and Chrome refuses attach() in that case. Expose that failure.
      result.proxyState = "attachment-error";
    }
  }
  return result;
}

async function attachPasskeyProxyIfEligible() {
  if (proxyRefresh) return proxyRefresh;
  proxyRefresh = withProxyOperation(async () => {
    const status = await sendNativeMessageWithPairing({ type: "getPasskeyProxyStatus" });
    const result = status && status.type === "passkeyProxyStatus"
      ? await syncPasskeyProxyFromStatus(status)
      : {
        type: "passkeyProxyStatus", unlocked: false, paired: false,
        proxyState: status && status.type === "pairingRequired" ? "unpaired" : "unavailable"
      };
    if (status?.type !== "passkeyProxyStatus") void applyActionIcon(iconStateForResponse(result));
    await reportBrowserDiagnostics(result);
    return result;
  });
  try { return await proxyRefresh; } finally { proxyRefresh = null; }
}

// Optional diagnostics deliberately stay read-only. Chrome's password-saving setting
// says nothing about OS passkey providers or password autofill, and getAll() cannot
// reliably identify every manager. Never turn these observations into "exclusive".
const KNOWN_PASSWORD_MANAGERS = new Set([
  "nngceckbapebfimnlniiiahkandclblb", // Bitwarden
  "aeblfdkhhhdcdjpifhhbdiojplfjncoa", // 1Password
  "hdokiejnpimakedhajhdlcegeplioahd", // LastPass
  "fdjamakpfbbddfjaooikfcpapjohcfmg", // Dashlane
  "oboonakemofpalcgghocfoadofidjkkk", // KeePassXC
  "pejdijmoenmkgeppbflobdenhhabjlaj" // iCloud Passwords (Apple Chrome Web Store listing)
]);

async function getBrowserManagerDiagnostics() {
  const result = {
    checked: false, permissionState: "unavailable", passwordSavingEnabled: null,
    extensionScanState: "not-checked", extensions: []
  };
  try {
    if (!chrome.permissions) return result;
    const granted = await chrome.permissions.contains({ permissions: ["privacy", "management"] });
    result.permissionState = granted ? "granted" : "not-granted";
    if (!granted) return result;
  } catch (_) { return result; }
  result.checked = true;
  try {
    const setting = await chrome.privacy.services.passwordSavingEnabled.get({});
    if (typeof setting.value === "boolean") result.passwordSavingEnabled = setting.value;
  } catch (_) { /* unavailable settings stay unknown */ }
  try {
    const extensions = await chrome.management.getAll();
    result.extensions = extensions.filter((extension) => extension.enabled && extension.id !== chrome.runtime.id
      && (KNOWN_PASSWORD_MANAGERS.has(extension.id) || (extension.permissions || []).includes("webAuthenticationProxy")))
      .map(({ name }) => ({ name }));
    result.extensionScanState = "complete";
  } catch (_) {
    result.checked = false;
    result.extensionScanState = "unavailable";
  }
  return result;
}

// Only observations leave the browser. A report cannot grant permission, change a
// preference, unlock the vault or claim that every system provider was inspected.
async function reportBrowserDiagnostics(status, diagnostics) {
  const result = diagnostics || await getBrowserManagerDiagnostics();
  const report = {
    proxyState: status && status.proxyState || "unavailable",
    permissionState: result.permissionState,
    passwordSavingEnabled: result.passwordSavingEnabled,
    extensionScanState: result.extensionScanState,
    enabledManagers: result.extensions.slice(0, 20).map(({ name }) =>
      Array.from(String(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, "")).slice(0, 120).join("")
    ).filter(Boolean)
  };
  try {
    const response = await sendNativeMessageWithPairing({ type: "reportBrowserDiagnostics", report });
    // The app encodes ExtensionBridgeResponse.acknowledged as {"type":"ok"}.
    return !!(response && response.type === "ok");
  } catch (_) { return false; }
}

// tabs.create extension pages have sender.tab too. Permit only our own page origin;
// a content script retains the website's sender.url and cannot open native settings.
function isMyPassPage(sender) {
  return !!(sender && sender.id === chrome.runtime.id && typeof sender.url === "string"
    && sender.url.startsWith(chrome.runtime.getURL("")));
}

function showPasskeyBadge(text) {
  if (chrome.action && chrome.action.setBadgeText) chrome.action.setBadgeText({ text }).catch(() => {});
}

function showBasicNotification(id, message) {
  if (!chrome.notifications || typeof chrome.notifications.create !== "function") return;
  try {
    Promise.resolve(chrome.notifications.create(id, {
      type: "basic",
      iconUrl: "icons/icon48.png",
      title: "MyPass",
      message
    })).catch(() => {});
  } catch (_) {}
}

// Passkey ceremonies and the save / 2FA / settings prompts all surface through this one
// function, so the three behaviours cannot drift apart. Order:
//   1. the toolbar popup (action.openPopup). It rejects in a window with no toolbar, in an
//      inactive window, or under policy; any rejection simply means "try the next surface".
//   2. a separate extension window on prompt.html (prompts only; popup.html must not be reused,
//      it looks the "active tab" up with currentWindow and would aim at the window itself).
//   3. the badge, plus whatever `onUnavailable` does (the passkey notification).
// `badgeOnly` skips 1 and 2 entirely (badge, and the record waits for an explicit open of the
// extension): used for everything the PAGE started without a user gesture, because both
// action.openPopup and a focused window are browser UI a page could otherwise summon at will.
// A passkey passes `badge: "KEY"` (set first, as it always was), `windowFallback: false` and its
// notification as `onUnavailable`, so its `passkeyConfirmation` gate is unchanged.
async function openMyPassPrompt(spec) {
  const record = (spec && spec.record) || null;
  if (spec && spec.badge) showPasskeyBadge(spec.badge);
  // A prompt for a tab the user is not looking at must not raise a popup over something else
  // (openPopup shows the popup for the window's ACTIVE tab) or steal focus with a new window.
  if (record && spec.badgeOnly === true) {
    showPromptBadge();
    return "badge";
  }
  if (record && !(await isPromptTabVisible(record))) {
    showPromptBadge();
    return "badge";
  }
  if (await tryOpenActionPopup(record && record.windowId)) return "popup";
  if (spec && spec.windowFallback === true && record && (await openPromptWindow(record))) return "window";
  if (spec && typeof spec.onUnavailable === "function") spec.onUnavailable();
  if (record) showPromptBadge();
  return "badge";
}

function tryOpenActionPopup(windowId) {
  if (!chrome.action || typeof chrome.action.openPopup !== "function") return Promise.resolve(false);
  try {
    const opened = typeof windowId === "number"
      ? chrome.action.openPopup({ windowId })
      : chrome.action.openPopup();
    return Promise.resolve(opened).then(() => true, () => false);
  } catch (_) {
    return Promise.resolve(false);
  }
}

function openPasskeyPopup(requestId) {
  const notify = () => {
    readNotificationSettings().then((settings) => withPasskeyState(async () => {
      if (!settings.passkeyConfirmation) return;
      if (requestId !== undefined) {
        const pending = await readPending();
        if (pending?.requestId !== requestId || pending.sheet || !passkeyAwaitingApproval(pending)) return;
      }
      showBasicNotification(
        "mypass-passkey",
        i18n.t("notifyPasskeyConfirm")
      );
    })).catch(() => {});
  };
  return openMyPassPrompt({ badge: "KEY", windowFallback: false, onUnavailable: notify });
}

const PASSKEY_SHEET_ACK_MS = 1000;

async function resolvePasskeySource(origin) {
  try {
    if (!chrome.webNavigation?.getFrame || !origin.startsWith("https://")) return null;
    const tabs = await new Promise((resolve) => {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }, (result) => {
        resolve(chrome.runtime.lastError ? [] : result);
      });
    });
    if (tabs?.length !== 1) return null;
    const [tab] = tabs;
    if (tab.status !== "complete" || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId)) return null;
    const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
    if (new URL(frame?.url ?? tab.url).origin !== origin) return null;
    const source = { tabId: tab.id, frameId: 0, documentId: frame?.documentId, origin, windowId: tab.windowId };
    return validPasskeySource(source, origin) ? source : null;
  } catch (_) {
    return null;
  }
}

function validPasskeySource(source, origin) {
  return source?.frameId === 0 && Number.isInteger(source.tabId) && Number.isInteger(source.windowId)
    && typeof source.documentId === "string" && source.documentId.length > 0
    && source.origin === origin && origin.startsWith("https://");
}

function sendPasskeySheetMessage(sheet, message) {
  return chrome.tabs.sendMessage(sheet.tabId, message, { frameId: 0, documentId: sheet.documentId });
}

function dismissPasskeySheet(pending) {
  if (!pending?.sheet) return;
  const { requestId, sheet } = pending;
  try {
    void sendPasskeySheetMessage(sheet, { type: "passkeySheetDismiss", requestId, sheetId: sheet.sheetId }).catch(() => {});
  } catch (_) {
    // Closing or navigating the tab can remove the recipient.
  }
}

function passkeyAwaitingApproval(pending) {
  return pending && (pending.phase === undefined || pending.phase === "awaiting");
}

function samePasskeyRequest(pending, kind, requestId) {
  return pending && pending.requestId === requestId && pending.kind === kind;
}

// Called with the state queue held. Revoke the token before opening the existing UI.
async function fallbackFromPasskeySheet(pending) {
  const { sheet, ...fallback } = pending;
  await writePending(fallback);
  dismissPasskeySheet(pending);
  releaseSocialSavePasskeyTarget(pending.requestId);
  if (!cancelledPasskeys.has(pending.requestId) && Date.now() < pending.startedAt + PASSKEY_WATCHDOG_MS) {
    void openPasskeyPopup(pending.requestId);
  }
}

async function showPasskeySheet(record) {
  const { sheet, requestId, kind, rpId, originUrl, preferredEntryId } = record;
  reserveSocialSavePasskeyTarget(requestId, sheet);
  revokeAutofillOfferInTab(sheet.tabId, sheet.documentId);
  const model = {
    type: "passkeySheetShow", sheetId: sheet.sheetId, requestId, kind, rpId, originUrl, preferredEntryId,
    approvalCutoffMs: record.startedAt + PASSKEY_APPROVAL_WINDOW_MS,
    deadlineMs: record.startedAt + PASSKEY_WATCHDOG_MS,
    matches: record.matches.map(({ id, title, username, hasPasskey }) => ({ id, title, username, hasPasskey }))
  };
  let timer;
  let ack;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(0, sheet.ackBy - Date.now()));
    });
    ack = await Promise.race([sendPasskeySheetMessage(sheet, model), timeout]);
  } catch (_) {
    // Unreachable or replaced document. The queue below decides whether to fall back.
  } finally {
    clearTimeout(timer);
  }
  const acknowledged = Date.now() <= sheet.ackBy && ack?.type === "passkeySheetShown"
    && ack.requestId === requestId && ack.sheetId === sheet.sheetId;
  await withPasskeyState(async () => {
    const current = await readPending();
    if (!samePasskeyRequest(current, kind, requestId) || !passkeyAwaitingApproval(current)
      || current.sheet?.sheetId !== sheet.sheetId || cancelledPasskeys.has(requestId)) return;
    if (acknowledged) {
      const { ackBy, ...binding } = sheet;
      await writePending({ ...current, sheet: binding });
    } else {
      await fallbackFromPasskeySheet(current);
    }
  });
}

// An acknowledged binding can outlive a worker. An interrupted delivery can only
// wait out the remainder of its original ack budget.
async function recoverPasskeySheet() {
  const pending = await readPending();
  if (!passkeyAwaitingApproval(pending) || pending.sheet?.ackBy === undefined) return;
  const sheetId = pending.sheet.sheetId;
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, pending.sheet.ackBy - Date.now())));
  await withPasskeyState(async () => {
    const current = await readPending();
    if (passkeyAwaitingApproval(current) && current.sheet?.sheetId === sheetId
      && current.sheet.ackBy !== undefined && !cancelledPasskeys.has(current.requestId)) {
      await fallbackFromPasskeySheet(current);
    }
  });
}

// Chrome rejects malformed responseJson without settling the website's request.
// Keep the watchdog and UI reservation until Chrome acknowledges completion; a
// native save alone does not mean the browser accepted the credential. Never log
// responseJson or raw API errors here: they can contain credential material.
async function completePasskeyRequest(kind, details, expectedPhase) {
  const { requestId } = details;
  const reservation = await withPasskeyState(async () => {
    const pending = await readPending();
    if (!samePasskeyRequest(pending, kind, requestId)) return null;
    if (expectedPhase !== undefined && (pending.terminal ?? pending.phase) !== expectedPhase) return null;
    const { sheet, ...rest } = pending;
    const completionAttempt = (pending.completionAttempt ?? 0) + 1;
    await writePending({ ...rest, phase: "completing", terminal: "settling", completionAttempt });
    const settlement = { watchdogDeferrals: 0 };
    settlingPasskeys.set(requestId, settlement);
    return { ...pending, completionAttempt, settlement };
  });
  if (expectedPhase !== undefined && !reservation) return { error: passkeyRequestEnded() };
  dismissPasskeySheet(reservation);
  const ownsCompletion = (pending) => samePasskeyRequest(pending, kind, requestId)
    && pending.terminal === "settling" && pending.completionAttempt === reservation?.completionAttempt
    && settlingPasskeys.get(requestId) === reservation.settlement;
  const complete = kind === "create"
    ? (value) => chrome.webAuthenticationProxy.completeCreateRequest(value)
    : (value) => chrome.webAuthenticationProxy.completeGetRequest(value);
  let completionError = null;
  let acknowledged = false;
  // Diagnostic only: sites such as Google hide the real reason behind a generic
  // "no passkey" screen, so record which ceremony failed and why. Deliberately
  // limited to kind, error name and message — never the challenge, user handle,
  // credential material or requestDetailsJson.
  if (details.error) {
    console.warn(`MyPass: passkey ${kind} completed with error — ${details.error.name}: ${details.error.message}`);
  }
  try {
    try {
      await complete(details);
      acknowledged = true;
    } catch (_) {
      completionError = {
        name: "OperationError",
        message: i18n.t(kind === "create" ? "passkeyFailureNoticeCreate" : "passkeyFailureNoticeGet")
      };
      const canRetry = await withPasskeyState(async () => {
        const pending = await readPending();
        // A stale Chrome rejection must not publish a failure for the next ceremony.
        if (!reservation) return true;
        if (!ownsCompletion(pending)) return false;
        await new Promise((resolve) => chrome.storage.session.set({
          [PASSKEY_FAILURE_KEY]: { requestId, kind, error: completionError }
        }, () => {
          void chrome.runtime.lastError;
          resolve();
        })).catch(() => {}); // A failed UI notice must not prevent browser settlement.
        return true;
      });
      try {
        // A DOMException completion can settle the request without parsing credential JSON.
        if (canRetry) {
          await complete({ requestId, error: completionError });
          acknowledged = true;
        }
      } catch (_) {
        // Keep the watchdog if Chrome rejected the retry.
      }
    }
    const stillOwned = await withPasskeyState(async () => {
      if (!reservation) return true;
      if (!ownsCompletion(await readPending())) return false;
      if (acknowledged) await clearPasskeyReservation(requestId);
      return true;
    });
    const error = completionError || (!stillOwned && passkeyRequestEnded());
    return error ? { error } : {};
  } finally {
    if (reservation && settlingPasskeys.get(requestId) === reservation.settlement) {
      settlingPasskeys.delete(requestId);
    }
  }
}

async function clearPasskeyReservation(requestId) {
  await clearPending();
  releaseSocialSavePasskeyTarget(requestId);
  settlingPasskeys.delete(requestId);
  chrome.alarms.clear(PASSKEY_WATCHDOG_ALARM);
  showPasskeyBadge("");
}

function passkeyRequestEnded() {
  return passkeyNotAllowedError("The website canceled this passkey request. Try again on the website.");
}

async function handlePasskeyRequest(kind, requestId, requestDetailsJson, source = null) {
  const originUrl = originFromRequestDetails(requestDetailsJson);
  if (!originUrl) {
    await completePasskeyRequest(kind, {
      requestId, error: passkeyNotAllowedError("Could not determine the ceremony origin")
    });
    return;
  }
  dispatchingPasskeys.add(requestId);
  try {
    // Reserve before the native round trip. All state transitions share a queue with
    // cancellation/completion so simultaneous sites cannot overwrite each other, and
    // a late native reply cannot resurrect a ceremony Chrome already canceled.
    const reserved = await withPasskeyState(async () => {
      if (await readPending() || cancelledPasskeys.has(requestId)) return false;
      await new Promise((resolve) => chrome.storage.session.remove([PASSKEY_FAILURE_KEY], resolve));
      if (await writePending({ kind, requestId, originUrl, startedAt: Date.now(), phase: "checking" })) {
        socialSavePasskeyTargets.set(requestId, null);
      }
      chrome.alarms.create(PASSKEY_WATCHDOG_ALARM, { delayInMinutes: PASSKEY_WATCHDOG_MS / 60000 });
      return true;
    });
    if (!reserved) {
      if (!cancelledPasskeys.has(requestId)) await completePasskeyRequest(kind, {
        requestId, error: { name: "AbortError", message: "Another passkey ceremony is already pending" }
      });
      return;
    }
    if (cancelledPasskeys.has(requestId)) return;
    const targetReady = Promise.resolve(source).then((target) => {
      if (!validPasskeySource(target, originUrl)) return null;
      // The slot already exists. Its target can block page offers while phase one
      // is still in flight, and clearing the slot fences a late source resolution.
      if (socialSavePasskeyTargets.has(requestId) && !cancelledPasskeys.has(requestId)) {
        reserveSocialSavePasskeyTarget(requestId, target);
      }
      return target;
    }).catch(() => null);
    const messageType = kind === "create" ? "passkeyCreate" : "passkeyGet";
    const response = await sendNativeMessageWithPairing({ type: messageType, requestId, requestDetailsJson, originUrl });
    const ready = !response?.error && response?.type === (kind === "create" ? "passkeyCreatePending" : "passkeyGetPending");
    const target = ready ? await targetReady : null;
    const record = await withPasskeyState(async () => {
      const current = await readPending();
      if (!samePasskeyRequest(current, kind, requestId) || current.phase !== "checking"
        || cancelledPasskeys.has(requestId)) return null;
      if (!ready) return current;
      const next = {
        kind, requestId, originUrl, startedAt: current.startedAt, phase: "awaiting",
        rpId: response.rpId, rpName: response.rpName, matches: response.matches || []
      };
      if (kind === "create" && typeof response.preferredEntryId === "string") {
        next.preferredEntryId = response.preferredEntryId;
      }
      if (target) {
        next.sheet = { ...target, sheetId: crypto.randomUUID(), ackBy: Date.now() + PASSKEY_SHEET_ACK_MS };
      }
      await writePending(next);
      if (!next.sheet && !cancelledPasskeys.has(requestId)) void openPasskeyPopup(requestId);
      return next;
    });
    if (!record) {
      // A cancellation while phase one is in flight must follow the native reply,
      // so it removes any candidate the app parked after the browser cancelled.
      await cancelNativePasskey(requestId);
      return;
    }
    if (response?.error) {
      await completePasskeyRequest(kind, { requestId, error: response.error }, "checking");
      return;
    }
    if (ready) {
      if (record.sheet && !cancelledPasskeys.has(requestId)) await showPasskeySheet(record);
      return;
    }
    const reason = !response ? "MyPass did not respond"
      : response.type === "locked" ? "MyPass is locked"
      : response.type === "pairingRequired" ? "MyPass is not paired with this browser"
      : response.type === "error" ? "MyPass is unavailable"
      : `Unexpected MyPass response: ${response.type}`;
    await completePasskeyRequest(kind, { requestId, error: passkeyNotAllowedError(reason) }, "checking");
  } finally {
    dispatchingPasskeys.delete(requestId);
    cancelledPasskeys.delete(requestId);
  }
}

function cancelNativePasskey(requestId) {
  return sendNativeMessageWithPairing({ type: "passkeyCancel", requestId }).catch(() => {});
}

function isSheetSender(pending, message, sender) {
  const sheet = pending.sheet;
  return sheet && message.sheetId === sheet.sheetId && sender?.id === chrome.runtime.id
    && sender.tab?.id === sheet.tabId && sender.frameId === 0 && sender.documentId === sheet.documentId
    && sender.origin === sheet.origin;
}

function validPasskeyAction(pending, message, kind) {
  if (!kind) return message.entryId === undefined && message.replace === undefined;
  if (pending.kind !== kind || !passkeyPresenceDeadlineFits(pending)) return false;
  const { entryId, replace } = message;
  const offered = typeof entryId === "string" && pending.matches?.find((match) => match.id === entryId);
  if (kind === "get") return !!offered && replace === undefined;
  return typeof replace === "boolean" && ((offered && replace === (offered.hasPasskey === true))
    || (entryId === null && !replace));
}

function claimPasskeyAction(message, sender, kind, fromSheet) {
  return withPasskeyState(async () => {
    const pending = await readPending();
    if (!pending || pending.terminal || cancelledPasskeys.has(pending.requestId)) return null;
    const awaiting = passkeyAwaitingApproval(pending);
    const authorized = fromSheet
      ? awaiting && isSheetSender(pending, message, sender)
      : (!pending.sheet && awaiting) || (!kind && ["checking", "completing"].includes(pending.phase));
    if (!authorized || pending.requestId !== message.requestId || !validPasskeyAction(pending, message, kind)) {
      // Only the authenticated sheet for this request can trigger fallback.
      if (fromSheet && authorized && pending.requestId === message.requestId) {
        await fallbackFromPasskeySheet(pending);
      }
      return null;
    }
    if (!kind) return reservePasskeyCancellation(pending);
    await writePending({ ...pending, phase: "completing" });
    chrome.alarms.create(PASSKEY_WATCHDOG_ALARM, { delayInMinutes: PASSKEY_PRESENCE_BUDGET_MS / 60000 });
    return { pending };
  });
}

// Called with the state queue held. Persist the cancellation claim across worker
// restarts so the watchdog and a later Chrome cancellation cannot both send it.
async function reservePasskeyCancellation(pending) {
  const cancellation = passkeyCancellation(pending);
  if (pending.terminal !== "cancelling") {
    const { sheet, ...rest } = pending;
    await writePending({ ...rest, phase: "completing", terminal: "cancelling", cancellationClaimed: true });
  }
  return cancellation;
}

function passkeyCancellation(pending) {
  const native = !pending.cancellationClaimed
    && !(pending.phase === "checking" && dispatchingPasskeys.has(pending.requestId));
  return { pending, native };
}

async function finishPasskeyCancellation({ pending, native }, reason) {
  dismissPasskeySheet(pending);
  if (native) void cancelNativePasskey(pending.requestId);
  if (reason) {
    return completePasskeyRequest(pending.kind, {
      requestId: pending.requestId, error: passkeyNotAllowedError(reason)
    }, "cancelling");
  }
  return {};
}

async function handlePasskeyAction(message, sender) {
  const { type, requestId } = message;
  const kind = type === "passkeyCreateConfirm" ? "create" : type === "passkeyGetApprove" ? "get" : null;
  const completeType = kind === "create" ? "passkeyCreateComplete" : kind === "get" ? "passkeyGetComplete" : "ok";
  const fromSheet = Object.hasOwn(message, "sheetId");
  const reply = (error) => ({ type: completeType, requestId, ...(error && { error }) });
  const claim = await claimPasskeyAction(message, sender, kind, fromSheet);
  if (!claim) return reply(passkeyNotAllowedError("This passkey request is no longer awaiting confirmation"));
  if (!kind) {
    const result = await finishPasskeyCancellation(claim, "User cancelled");
    return reply(result.error);
  }

  let response;
  let error;
  try {
    const { entryId, replace } = message;
    const native = kind === "create" ? { type, requestId, entryId, replace } : { type, requestId, entryId };
    response = await sendNativeMessageWithPairing(native);
    if (response?.type !== completeType || response.requestId !== requestId) {
      error = passkeyNotAllowedError("MyPass could not complete the passkey request. Unlock MyPass and try again on the website.");
    }
  } catch (_) {
    error = passkeyNotAllowedError("MyPass could not complete the passkey request. Try again on the website.");
  }
  const result = await completePasskeyRequest(kind, error ? { requestId, error } : {
    requestId, responseJson: response.responseJson, error: response.error
  }, "completing");
  return fromSheet || result.error || error ? reply(result.error || error || response.error) : response;
}

// Answers `true` only while enabled AND unlocked; attached-but-locked answers `false`
// rather than claiming to be a usable authenticator. Every request must be answered —
// an early return leaves Chrome waiting forever.
async function answerIsUvpaa(requestId) {
  const answer = (isUvpaa) => chrome.webAuthenticationProxy.completeIsUvpaaRequest({ requestId, isUvpaa });
  if (!(await readPasskeyProxyEnabled())) {
    answer(false);
    return;
  }
  // attachAllowed, not unlocked: it also folds in the app-side opt-in, so a vault that
  // is unlocked with the feature turned off still answers false.
  const status = await fetchPasskeyProxyStatus();
  answer(!!(status && status.attachAllowed));
}

async function setPasskeyProxyEnabled(message) {
  return withProxyOperation(async () => {
    const response = await sendNativeMessageWithPairing(message);
    // A failed or refused setting change must not change interception or its cache.
    if (response && response.type === "passkeyProxyEnabled") {
      await writePasskeyProxyEnabledCache(response.enabled);
      if (!response.enabled && chrome.webAuthenticationProxy) {
        await chrome.webAuthenticationProxy.detach().catch(() => {});
      } else {
        const status = await fetchPasskeyProxyStatus();
        if (status) await syncPasskeyProxyFromStatus(status);
      }
    }
    return response;
  });
}

// Address data is domain-independent, so content scripts must never request it.
// Only our popup can start this two-step flow. A challenged content-script report
// supplies Chrome's authenticated documentId before any native address is read.
const addressScans = new Map();
const addressTargets = new Map();
const ADDRESS_TARGET_TTL_MS = 120000;

function addressError(code) { return { type: 'error', code }; }
function isToolbarPopup(sender) {
  return !!(sender && sender.id === chrome.runtime.id && typeof sender.url === "string"
    && sender.url === chrome.runtime.getURL('popup.html'));
}
function isAddressPopup(sender) {
  return isToolbarPopup(sender);
}
// The options page opens in a tab (open_in_tab), so its sender carries sender.tab. Only this
// exact page qualifies, not other extension pages such as browser-check.html; the query and
// hash (the router's #/page/... route) are ignored when comparing the URL.
function isOptionsPage(sender) {
  return !!(sender && sender.id === chrome.runtime.id && typeof sender.url === 'string'
    && sender.url.split(/[?#]/)[0] === chrome.runtime.getURL('app/app.html'));
}
function activeAddressTab() {
  return new Promise((resolve) => chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (chrome.runtime.lastError) { resolve(null); return; }
    const tab = tabs && tabs[0];
    resolve(tab && typeof tab.id === 'number' && urlMatch.isHttpsAddressPage(tab.url) ? tab : null);
  }));
}
function sendAddressToDocument(target, message) {
  return new Promise((resolve) => chrome.tabs.sendMessage(target.tabId, message,
    { frameId: 0, documentId: target.documentId }, (response) => {
      resolve(chrome.runtime.lastError ? addressError('address_page_changed') : response);
    }));
}
async function prepareAddressFill(message) {
  const person = !!(message && message.person === true);
  const tab = await activeAddressTab();
  if (!tab) return addressError('address_no_form');
  if (!(await readAutofillSettings()).showAddresses) return addressError('address_disabled');
  for (const [key, target] of addressTargets) {
    if (Date.now() - target.at > ADDRESS_TARGET_TTL_MS) addressTargets.delete(key);
  }
  if (addressTargets.size > 50 || addressScans.size > 10) return addressError('address_retry');
  const challenge = crypto.randomUUID();
  return new Promise((resolve) => {
    const finish = (result) => {
      clearTimeout(timer);
      addressScans.delete(challenge);
      resolve(result);
    };
    const timer = setTimeout(() => finish(addressError('address_no_form')), 5000);
    addressScans.set(challenge, { tabId: tab.id, url: tab.url, finish });
    chrome.tabs.sendMessage(tab.id, { type: 'queryAddressForm', url: tab.url, challenge, person },
      { frameId: 0 }, () => {
        if (chrome.runtime.lastError) finish(addressError('address_no_form'));
      });
  });
}
function acceptAddressReport(message, sender) {
  const scan = addressScans.get(message.challenge);
  if (!scan || !sender || sender.id !== chrome.runtime.id || !sender.tab
    || sender.tab.id !== scan.tabId || sender.frameId !== 0 || !sender.documentId
    || sender.url !== scan.url) return addressError('address_page_changed');
  const forms = Array.isArray(message.forms) ? message.forms.filter((form) => form
    && typeof form.id === 'string' && /^\d+$/.test(form.id)
    && typeof form.label === 'string' && form.label.length <= 80
    && Number.isInteger(form.fields) && form.fields > 0 && form.fields < 100
    && typeof form.focused === 'boolean').slice(0, 30) : [];
  if (!forms.length) {
    scan.finish(addressError('address_no_form'));
    return { type: 'ok' };
  }
  const target = { tabId: scan.tabId, url: scan.url, documentId: sender.documentId,
    forms, at: Date.now(), challenge: message.challenge };
  addressTargets.set(message.challenge, target);
  scan.finish({ type: 'addressForms', token: message.challenge, url: scan.url, forms });
  return { type: 'ok' };
}
async function fillSelectedAddress(message) {
  const target = addressTargets.get(message.token);
  addressTargets.delete(message.token); // never replay a user's confirmation
  if (!target || Date.now() - target.at > ADDRESS_TARGET_TTL_MS
    || typeof message.id !== 'string' || !target.forms.some((form) => form.id === message.groupId)) {
    return addressError('address_page_changed');
  }
  const sameTab = (tab) => tab && tab.id === target.tabId && tab.url === target.url;
  if (!(await readAutofillSettings()).showAddresses) return addressError('address_disabled');
  if (!sameTab(await activeAddressTab())) return addressError('address_page_changed');
  const response = await sendNativeMessageWithPairing({ type: 'fillAddress', id: message.id, url: target.url });
  if (!response || response.type !== 'address') {
    if (response && ['locked', 'pairingRequired'].includes(response.type)) return response;
    return addressError('address_unavailable');
  }
  if (!response.address || typeof response.address.id !== 'string'
    || response.address.id.toLowerCase() !== message.id.toLowerCase()) return addressError('address_unavailable');
  if (!(await readAutofillSettings()).showAddresses) return addressError('address_disabled');
  if (!sameTab(await activeAddressTab())) return addressError('address_page_changed');
  const result = await sendAddressToDocument(target, { type: 'applyAddress', url: target.url,
    challenge: target.challenge, groupId: message.groupId, address: response.address });
  // Never forward arbitrary content-script/native data back to the popup.
  return result && result.type === 'addressFilled' && Number.isInteger(result.filled) && result.filled > 0
    ? { type: 'addressFilled', filled: result.filled }
    : addressError(result && ['address_form_changed', 'address_no_values'].includes(result.code)
      ? result.code : 'address_page_changed');
}

// The popup's person fill: like fillSelectedAddress, but the native `fillPerson` answers with the
// person and its address (the chosen one, else the person's default linked address, or none), and
// the page fills both, the person's own fields included, into the chosen form.
async function fillSelectedPerson(message) {
  const target = addressTargets.get(message.token);
  addressTargets.delete(message.token); // never replay a user's confirmation
  const addressId = message.addressId === undefined ? undefined : message.addressId;
  if (!target || Date.now() - target.at > ADDRESS_TARGET_TTL_MS
    || !isIdentityId(message.id) || (addressId !== undefined && !isIdentityId(addressId))
    || !target.forms.some((form) => form.id === message.groupId)) {
    return addressError('address_page_changed');
  }
  const sameTab = (tab) => tab && tab.id === target.tabId && tab.url === target.url;
  if (!(await readAutofillSettings()).showAddresses) return addressError('address_disabled');
  if (!sameTab(await activeAddressTab())) return addressError('address_page_changed');
  const filled = await nativePersonFill(message.id, addressId, target.url);
  if (filled.type !== 'identity') return filled;
  if (!(await readAutofillSettings()).showAddresses) return addressError('address_disabled');
  if (!sameTab(await activeAddressTab())) return addressError('address_page_changed');
  const result = await sendAddressToDocument(target, { type: 'applyAddress', url: target.url,
    challenge: target.challenge, groupId: message.groupId, address: filled.address, person: filled.person });
  return result && result.type === 'addressFilled' && Number.isInteger(result.filled) && result.filled > 0
    ? { type: 'addressFilled', filled: result.filled }
    : addressError(result && ['address_form_changed', 'address_no_values'].includes(result.code)
      ? result.code : 'address_page_changed');
}

// --- Registration form identity fill -------------------------------------------------------
//
// The inline identity icon of a registration form (content.js, top frame only) lists the vault's
// Address entries and fills the form from the chosen one. Unlike the popup-only browse views this
// is asked by a content script, so every request must come from the top frame of an https page
// whose url the message names, with the address switch on (re-read here, never trusted from the
// page). The list carries only id, title and an address's name, never a person field: a person row
// is its title and its linked address ids (every person field is protected in the vault, and this
// list reaches the page's shadow root before the user picks anyone). The fill answers to the very
// document that asked (sendResponse), with the address fields only.
const IDENTITY_LIST_LIMIT = 50;
const IDENTITY_ADDRESS_FIELDS = Object.freeze(["fullName", "givenName", "familyName", "organization",
  "addressLine1", "addressLine2", "city", "region", "postalCode", "countryCode", "countryName", "phone", "email"]);
const IDENTITY_PERSON_FIELDS = Object.freeze(["fullName", "givenName", "middleName", "familyName", "email", "birthDate"]);
const IDENTITY_MAX_LINKS = 64;

function isIdentityId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

function sanitizedFields(source, keys) {
  const out = {};
  for (const key of keys) {
    const value = source && source[key];
    out[key] = typeof value === "string" ? value.slice(0, 1024) : "";
  }
  return out;
}

// The native `fillPerson` for person `id` (with `addressId` when the user picked one), checked and
// cut down to the person fields and the address fields: `{ type: 'identity', person, address }`
// where `address` is null when the person has no live linked address.
async function nativePersonFill(id, addressId, url) {
  const request = { type: "fillPerson", id, url };
  if (addressId !== undefined) request.addressId = addressId;
  const response = await sendNativeMessageWithPairing(request);
  if (response && ["locked", "pairingRequired"].includes(response.type)) return { type: response.type };
  if (!response || response.type !== "person" || !response.person || typeof response.person.id !== "string"
    || response.person.id.toLowerCase() !== id.toLowerCase()) return addressError("address_unavailable");
  const address = response.address;
  if (address !== undefined && address !== null && (typeof address !== "object" || typeof address.id !== "string"
    || (addressId !== undefined && address.id.toLowerCase() !== addressId.toLowerCase()))) {
    return addressError("address_unavailable");
  }
  const person = sanitizedFields(response.person, IDENTITY_PERSON_FIELDS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(person.birthDate)) person.birthDate = "";
  return { type: "identity", person, address: address ? sanitizedFields(address, IDENTITY_ADDRESS_FIELDS) : null };
}

function identityRows(response, kind) {
  return response.credentials
    .filter((entry) => entry && isIdentityId(entry.id) && typeof entry.title === "string")
    .map((entry) => {
      const row = {
        id: entry.id,
        kind,
        title: entry.title.slice(0, 200),
        // A person row never shows a value, even if an older app sends its email as the username.
        username: kind !== "person" && typeof entry.username === "string" ? entry.username.slice(0, 200) : "",
      };
      if (kind === "person") {
        row.addressIds = (Array.isArray(entry.addressIds) ? entry.addressIds : [])
          .filter(isIdentityId).slice(0, IDENTITY_MAX_LINKS);
      }
      return row;
    });
}

// People first, then the addresses no person links to; `addresses` holds every address, for the
// person rows' address picker. A person's links keep only addresses this list has. Only the inline
// panel (`raw` false) shows at most IDENTITY_LIST_LIMIT rows; the popup lists every entry, and the
// address pickers (popup and inline) always get every address.
async function identityList(raw) {
  // `raw` (the popup) gets a failed listing back as it came, so the popup can tell a missing
  // host or a stopped app apart, as it does for every other listing.
  const people = await sendNativeMessageWithPairing({ type: "listEntries", category: "people" });
  if (people && ["locked", "pairingRequired"].includes(people.type)) return raw ? people : { type: people.type };
  const response = await sendNativeMessageWithPairing({ type: "listEntries", category: "addresses" });
  if (response && ["locked", "pairingRequired"].includes(response.type)) return raw ? response : { type: response.type };
  if (!response || response.type !== "credentialList" || !Array.isArray(response.credentials)) {
    return raw ? response : addressError("address_unavailable");
  }
  const addresses = identityRows(response, "address");
  const known = new Map(addresses.map((row) => [row.id.toLowerCase(), row.id]));
  // An app without people (older than the person entry) answers an error: no people then.
  const persons = people && people.type === "credentialList" && Array.isArray(people.credentials)
    ? identityRows(people, "person") : [];
  const linked = new Set();
  for (const person of persons) {
    person.addressIds = person.addressIds.map((id) => known.get(id.toLowerCase())).filter(Boolean);
    for (const id of person.addressIds) linked.add(id);
  }
  const entries = [...persons, ...addresses.filter((row) => !linked.has(row.id))];
  return {
    type: "identityList",
    entries: raw ? entries : entries.slice(0, IDENTITY_LIST_LIMIT),
    addresses,
  };
}

function isIdentitySender(message, sender) {
  return !!(isContentScriptSender(sender) && sender.frameId === 0 && typeof sender.documentId === "string"
    && sender.documentId && typeof sender.url === "string" && urlMatch.isHttpsAddressPage(sender.url)
    && urlMatch.fillTargetMatches(message.url, sender.url));
}

async function identitySuggestions() {
  if (!(await readAutofillSettings()).showAddresses) return addressError("address_disabled");
  return identityList();
}

async function identityFill(message, sender) {
  if (!isIdentityId(message.id)) return addressError("address_unavailable");
  if (!(await readAutofillSettings()).showAddresses) return addressError("address_disabled");
  if (message.kind === "person") {
    if (message.addressId !== undefined && !isIdentityId(message.addressId)) return addressError("address_unavailable");
    return nativePersonFill(message.id, message.addressId, sender.url);
  }
  const response = await sendNativeMessageWithPairing({ type: "fillAddress", id: message.id, url: sender.url });
  if (response && ["locked", "pairingRequired"].includes(response.type)) return { type: response.type };
  if (!response || response.type !== "address" || !response.address || typeof response.address.id !== "string"
    || response.address.id.toLowerCase() !== message.id.toLowerCase()) return addressError("address_unavailable");
  const address = {};
  for (const key of IDENTITY_ADDRESS_FIELDS) {
    const value = response.address[key];
    address[key] = typeof value === "string" ? value.slice(0, 1024) : "";
  }
  return { type: "identity", address };
}

// --- Payment cards in the checkout field menu --------------------------------------------------
//
// The card number field's menu lists every Card entry (cards are not URL-matched) as brand, last
// four and holder; only a row the user chose comes back whole, for the asking https top-frame
// document (isIdentitySender). `showCards` is re-read per request, so turning it off stops both at
// once. Never log a reply or a request of this section: a `card` reply carries the number and CVV.
const CARD_LIST_LIMIT = 50;
const CARD_ID_PREFIX = "card-v1:";
const CARD_ID_MAX = 200;
const CARD_BRAND_MAX = 40;
const CARD_HOLDER_ROW_MAX = 200;
const CARD_HOLDER_MAX = 256;
const CARD_EXPIRY_MAX = 32;

function cardError(code) { return { type: "error", code }; }

function isCardId(value) {
  return typeof value === "string" && value.startsWith(CARD_ID_PREFIX) && value.length <= CARD_ID_MAX;
}

function cardSummaryRow(row) {
  if (!row || !isCardId(row.id) || typeof row.last4 !== "string" || !/^\d{4}$/.test(row.last4)) return null;
  return {
    id: row.id,
    brand: typeof row.brand === "string" && row.brand && row.brand.length <= CARD_BRAND_MAX ? row.brand : null,
    last4: row.last4,
    holder: typeof row.holder === "string" ? row.holder.slice(0, CARD_HOLDER_ROW_MAX) : "",
  };
}

// A list or fill reply is delivered only under the card authorization it was asked under:
// paymentCardRevision changes on every observed lock, a pairing change and turning cards off,
// so a reply that predates one of those carries no card data to the page.
const CARD_STALE = cardError("card_stale");

async function cardSuggestions(sender) {
  const generation = paymentCardRevision;
  if (!(await cardAutofillEnabled())) return cardError("card_disabled");
  const response = await sendNativeMessageWithPairing({ type: "listCards", url: sender.url });
  if (response && ["locked", "pairingRequired"].includes(response.type)) return { type: response.type };
  if (generation !== paymentCardRevision) return CARD_STALE;
  if (!response || response.type !== "cardList" || !Array.isArray(response.cards)) {
    return cardError("card_unavailable");
  }
  return { type: "cardList", cards: response.cards.map(cardSummaryRow).filter(Boolean).slice(0, CARD_LIST_LIMIT) };
}

// The chosen card's values with a checked shape. Without a usable number there is nothing to
// fill; an optional value of the wrong shape is left out rather than written into the page.
function sanitizedCard(card) {
  if (!card || typeof card.number !== "string" || !/^\d{12,19}$/.test(card.number)) return null;
  const text = (value, max) => (typeof value === "string" && value.length <= max ? value : "");
  let expiryMonth = Number.isInteger(card.expiryMonth) && card.expiryMonth >= 1 && card.expiryMonth <= 12
    ? card.expiryMonth : null;
  let expiryYear = Number.isInteger(card.expiryYear) && card.expiryYear >= 2000 && card.expiryYear <= 2099
    ? card.expiryYear : null;
  if (expiryMonth === null || expiryYear === null) expiryMonth = expiryYear = null;
  return {
    number: card.number,
    holder: text(card.holder, CARD_HOLDER_MAX),
    expiry: text(card.expiry, CARD_EXPIRY_MAX),
    expiryMonth,
    expiryYear,
    cvv: typeof card.cvv === "string" && /^\d{0,8}$/.test(card.cvv) ? card.cvv : "",
  };
}

async function cardFill(message, sender) {
  if (!isCardId(message.id)) return cardError("card_unavailable");
  const generation = paymentCardRevision;
  if (!(await cardAutofillEnabled())) return cardError("card_disabled");
  const response = await sendNativeMessageWithPairing({ type: "fillCard", id: message.id, url: sender.url });
  if (response && ["locked", "pairingRequired"].includes(response.type)) return { type: response.type };
  if (generation !== paymentCardRevision) return CARD_STALE;
  if (!response || response.type !== "card" || !response.card || response.card.id !== message.id) {
    return cardError("card_unavailable");
  }
  const card = sanitizedCard(response.card);
  return card ? { type: "card", card } : cardError("card_unavailable");
}

function cardAutofillEnabled() {
  return autofillSettingOn("showCards");
}

// Whether an autofill setting is on. A setting that cannot be read counts as off.
async function autofillSettingOn(name) {
  const key = autofillSettings.AUTOFILL_SETTINGS_KEY;
  const stored = await readProfileStorage(chrome.storage?.local, [key]).catch(() => null);
  return stored !== null && autofillSettings.normalizeAutofillSettings(stored[key])[name] === true;
}

// The hosted card picker is a separate, popup-only path. The native URLs are still the
// merchant's HTTPS URL, as for the ordinary picker. The bridge never receives frame metadata.
const hostedCards = (typeof require === 'function' ? require('./hosted-card-worker.js') : mypassHostedCardWorker)
  .create({
    async activeTab(tabId) {
      if (!Number.isInteger(tabId)) return null;
      const tab = await chrome.tabs.get(tabId);
      return tab.active === true && urlMatch.isHttpsAddressPage(tab.url) ? tab : null;
    },
    framesFor: tabId => chrome.webNavigation.getAllFrames({ tabId }),
    send: (tabId, message, target) => chrome.tabs.sendMessage(tabId, message, target),
    enabled: cardAutofillEnabled,
    revision: () => paymentCardRevision,
    list: url => cardSuggestions({ url }),
    resolve: (id, url) => cardFill({ id }, { url }),
    async stillAuthorized(id, url) {
      // The exact id includes this bridge's instance and the current vault incarnation.
      const reply = await sendNativeMessageWithPairing({ type: 'listCards', url });
      return reply?.type === 'cardList' && Array.isArray(reply.cards) && reply.cards.some(row => row?.id === id);
    },
  });

// Toolbar popups may have no MessageSender.documentId. A private port binds the choices to
// this live popup instance and retires them if it closes.
function connectHostedCardPopup(port) {
  if (port.name !== 'hostedCardPopup') return;
  if (!isToolbarPopup(port.sender) || port.sender.tab) {
    port.disconnect();
    return;
  }
  let open = true;
  let prepared = false;
  port.onDisconnect.addListener(() => {
    open = false;
    hostedCards.disconnect(port);
  });
  const reply = response => {
    if (!open) return;
    try { port.postMessage(response); } catch { hostedCards.disconnect(port); }
  };
  port.onMessage.addListener(message => {
    if (!open) return;
    if (message?.type === 'prepareHostedCard' && !prepared) {
      prepared = true;
      hostedCards.prepare(port, message.tabId, () => open).then(reply, () => reply(cardError('card_unavailable')));
    } else if (message?.type === 'fillHostedCard' && prepared) {
      hostedCards.fill(port, message).then(reply, () => reply(cardError('card_unavailable')));
    }
  });
}

function revokeCardAuthorization() {
  paymentCardRevision++;
  hostedCards.revoke();
}

// --- The one-time code of the step after a login fill (shared/automatic-code.js) --------------
//
// The page asks without a click, so everything here comes from the worker's own record of an
// explicit fill in that tab and from Chrome's sender, never from the message.
const AUTOMATIC_CODE_NONE = { type: "none" };

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch (_) {
    return false;
  }
}

// The top frame, or a frame of the same origin as the tab's top document.
async function isTopOrSameOriginFrame(tabId, frameId, url) {
  if (frameId === 0) return true;
  const top = await chrome.webNavigation?.getFrame?.({ tabId, frameId: 0 }).catch(() => null);
  return !!top && sameOrigin(top.url, url);
}

async function currentCodeDocument(sender) {
  try {
    const { frameId, documentId, url } = sender;
    const tabId = sender.tab.id;
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    return !!frame && frame.documentId === documentId && frame.url === url
      && (!frame.documentLifecycle || frame.documentLifecycle === "active")
      && await isTopOrSameOriginFrame(tabId, frameId, url);
  } catch (_) {
    return false;
  }
}

// A single-page app may rewrite its URL while the popup is open. The document the popup opened on
// is still the right target then, as long as its origin is the same.
async function popupCodeTarget(url, tabId, documentId) {
  if (!Number.isInteger(tabId) || typeof documentId !== "string" || !documentId || !urlMatch.isHttpsAddressPage(url)) return null;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.active !== true) return null;
  const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId: 0 }).catch(() => null);
  if (frame?.documentId !== documentId || !sameOrigin(frame.url, url)
    || (frame.documentLifecycle && frame.documentLifecycle !== "active")) return null;
  return { tab, frameId: 0, documentId: frame.documentId, url: frame.url };
}

async function claimAutomaticCode(sender) {
  if (!isContentScriptSender(sender) || !Number.isInteger(sender.tab.id) || !Number.isInteger(sender.frameId)
    || !sender.documentId || (sender.documentLifecycle && sender.documentLifecycle !== "active")
    || !socialSignIn.isHttpsUrl(sender.url) || !sameOrigin(sender.origin, sender.url)
    || !(await currentCodeDocument(sender)) || !(await isPromptTabVisible({ tabId: sender.tab.id }))) return AUTOMATIC_CODE_NONE;
  const claim = await automaticCodes.reserve(sender.tab.id, sender.url, sender.frameId);
  if (!claim) return AUTOMATIC_CODE_NONE;
  try {
    if (!(await autofillSettingOn("fillOneTimeCodes")) || !claim.current()) return AUTOMATIC_CODE_NONE;
    const response = await sendNativeMessageWithPairing({ type: "getAutomaticTotp", id: claim.handle, url: sender.url },
      () => (claim.current() ? undefined : AUTOMATIC_CODE_NONE));
    if (response?.type !== "totp" || typeof response.code !== "string" || !/^[0-9A-Za-z]{4,10}$/.test(response.code)
      || !(await currentCodeDocument(sender)) || !(await isPromptTabVisible({ tabId: sender.tab.id }))
      || !claim.current()) return AUTOMATIC_CODE_NONE;
    return { type: "automaticCode", code: response.code };
  } finally {
    claim.finish();
  }
}

// --- Pending prompts: save a login, save a 2FA seed, open settings ---------------------------
//
// The background owns every prompt record. A content script only *asks* (requestPrompt /
// openMyPassSettings). Login passwords stay in the worker; chrome.storage.session carries
// its redacted metadata and the other records. The popup and prompt window receive
// promptRecords.redactedView() and answer with `{ promptId, action }`. The content script never
// writes to it, so nothing here depends on the session area being reachable from a page context.
//
// Never log a record, a message that carries one, or a native request/response for one: logs for
// this feature may carry the kind, the prompt id and an error code only.
const PROMPT_WINDOW_KEY = "promptWindowId";
const PROMPT_BADGE_TEXT = "!";
const PROMPT_WINDOW_SIZE = { width: 420, height: 560 };
// A tab may open MyPass browser UI on its own initiative at most once per this window; every
// later prompt from the same tab only moves the badge. A site that fires many submits (or a
// script that re-triggers one) therefore cannot re-open or re-focus the popup / window in a loop.
const PROMPT_AUTO_OPEN_KEY = "promptAutoOpenAt";
const PROMPT_AUTO_OPEN_MS = 30000;
let promptStateQueue = Promise.resolve();
let promptWindowQueue = Promise.resolve();

// All reads-modify-writes of the record list go through one queue, like withPasskeyState, so two
// simultaneous requests cannot overwrite each other and a record can be consumed only once.
function withPromptState(operation) {
  const result = promptStateQueue.then(operation);
  promptStateQueue = result.catch(() => {});
  return result;
}

function withPromptWindow(operation) {
  const result = promptWindowQueue.then(operation);
  promptWindowQueue = result.catch(() => {});
  return result;
}

function sessionGetValue(key) {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.session) { resolve(undefined); return; }
    chrome.storage.session.get([key], (stored) => resolve(stored ? stored[key] : undefined));
  });
}

function sessionSetValue(key, value) {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.session) { resolve(); return; }
    chrome.storage.session.set({ [key]: value }, () => resolve());
  });
}

function sessionRemoveKey(key) {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.session) { resolve(); return; }
    chrome.storage.session.remove([key], () => resolve());
  });
}

// Social sign-in. Profile storage keeps unconfirmed observations across vault locks and
// switches. The session queue holds only confirmations made while locked.
const SOCIAL_SIGN_IN_CONFIRMATIONS_KEY = "socialSignInConfirmations";
const SOCIAL_SIGN_IN_PENDING_KEY = "socialSignInPending"; // Legacy key, removed without reading it.
const SOCIAL_SIGN_IN_ENABLED_KEY = "socialSignInEnabled";
const SOCIAL_SIGN_IN_DISABLE_PENDING_KEY = "socialSignInDisablePending";
const SOCIAL_SIGN_IN_UNCONFIRMED_KEY = "socialSignInUnconfirmed";
const SOCIAL_SIGN_IN_NEVER_ASK_KEY = "socialSignInNeverAsk";
const SOCIAL_SIGN_IN_NEVER_ASK_MAX_HOSTS = 500;
let socialSignInFlush = null;
let socialSignInQueueChain = Promise.resolve();
let socialSignInQueueEpoch = 0;
let socialSignInQueueNeedsClear = false;
let socialSignInLockState = null;
let socialSignInLockRevision = 0;
let socialSignInReplayNeedsRetry = false;
let legacySocialSignInQueueRetired = false;
let socialSignInProfileChain = Promise.resolve();
const SOCIAL_SIGN_IN_RECHECK_MS = 60 * 1000;
let socialSignInEnabledKnown = null;
let socialSignInStoredEnabled;
let socialSignInDisableCleanupPending = false;
let socialSignInCheckedAt = -Infinity;
let socialSignInNativeRequestId = 0;
let socialSignInSettingRequestId = 0;
let socialSignInDisableEpoch = 0;
let socialSignInConfirmationRevision = 0;

function withSocialSignInProfile(step) {
  const run = socialSignInProfileChain.then(step);
  socialSignInProfileChain = run.catch(() => {});
  return run;
}

function readProfileStorage(storage, keys) {
  return new Promise((resolve, reject) => {
    if (!storage) { reject(new Error("Storage is unavailable")); return; }
    storage.get(keys, (stored) => {
      if (chrome.runtime.lastError) reject(new Error("Could not read profile storage"));
      else resolve(stored || {});
    });
  });
}

function readSocialSignInProfile(keys) {
  return readProfileStorage(chrome.storage?.local, keys);
}

async function loadSocialSignInPreference() {
  if (socialSignInStoredEnabled !== undefined) return;
  const [stored, session] = await Promise.all([
    readSocialSignInProfile([SOCIAL_SIGN_IN_ENABLED_KEY]),
    chrome.storage?.session && readProfileStorage(chrome.storage.session, [SOCIAL_SIGN_IN_DISABLE_PENDING_KEY]),
  ]);
  const enabled = stored[SOCIAL_SIGN_IN_ENABLED_KEY];
  socialSignInStoredEnabled = typeof enabled === "boolean" ? enabled : null;
  socialSignInDisableCleanupPending = enabled === false || session?.[SOCIAL_SIGN_IN_DISABLE_PENDING_KEY] === true;
  if (socialSignInEnabledKnown === null) {
    socialSignInEnabledKnown = socialSignInDisableCleanupPending ? false : socialSignInStoredEnabled;
  }
}

function loadSocialSignInSetting() {
  return withSocialSignInProfile(async () => {
    await loadSocialSignInPreference();
    await finishSocialSignInDisable();
  });
}

function writeLocalProfile(values) {
  return new Promise((resolve, reject) => {
    if (!chrome.storage?.local) { reject(new Error("Local storage is unavailable")); return; }
    chrome.storage.local.set(values, () => {
      if (chrome.runtime.lastError) reject(new Error("Could not write the local profile"));
      else resolve();
    });
  });
}

function clearUnconfirmedSocialSignIns(keys = SOCIAL_SIGN_IN_UNCONFIRMED_KEY) {
  return new Promise((resolve, reject) => {
    if (!chrome.storage?.local) { reject(new Error("Local storage is unavailable")); return; }
    chrome.storage.local.remove(keys, () => {
      if (chrome.runtime.lastError) reject(new Error("Could not clear unconfirmed social sign-ins"));
      else resolve();
    });
  });
}

function pruneSocialSignInNeverAsk(hosts) {
  if (!Array.isArray(hosts)) return [];
  // Walk newest first so a duplicate keeps its most recent position.
  const newestHosts = new Set();
  for (let i = hosts.length - 1; i >= 0 && newestHosts.size < SOCIAL_SIGN_IN_NEVER_ASK_MAX_HOSTS; i--) {
    const host = hosts[i];
    if (socialSignIn.isCanonicalHttpsHost(host)) newestHosts.add(host);
  }
  return [...newestHosts].reverse();
}

function updateUnconfirmedSocialSignIns(step) {
  return withSocialSignInProfile(async () => {
    const stored = await readSocialSignInProfile([SOCIAL_SIGN_IN_UNCONFIRMED_KEY, SOCIAL_SIGN_IN_NEVER_ASK_KEY]);
    const previous = stored[SOCIAL_SIGN_IN_UNCONFIRMED_KEY];
    const storedNeverAsk = stored[SOCIAL_SIGN_IN_NEVER_ASK_KEY];
    const neverAsk = pruneSocialSignInNeverAsk(storedNeverAsk);
    const neverAskNeedsCleanup = storedNeverAsk !== undefined && (
      !Array.isArray(storedNeverAsk) || storedNeverAsk.length !== neverAsk.length
      || neverAsk.some((host, index) => host !== storedNeverAsk[index])
    );
    const now = Date.now();
    const profile = { now, records: socialSignIn.pruneUnconfirmed(previous, now), neverAsk };
    const result = step(profile);
    if (profile.neverAsk !== neverAsk || neverAskNeedsCleanup) {
      await writeLocalProfile({
        [SOCIAL_SIGN_IN_UNCONFIRMED_KEY]: profile.records,
        [SOCIAL_SIGN_IN_NEVER_ASK_KEY]: profile.neverAsk,
      });
    } else if (Object.keys(profile.records).length === 0) {
      if (previous !== undefined) await clearUnconfirmedSocialSignIns();
    } else if (JSON.stringify(profile.records) !== JSON.stringify(previous)) {
      await writeLocalProfile({ [SOCIAL_SIGN_IN_UNCONFIRMED_KEY]: profile.records });
    }
    for (const card of socialSaveCards.values()) {
      if (card.observation && !card.claimed
        && !socialSignIn.sameObservation(observationForHost(profile.records, card.host), card.observation)) {
        retireSocialSaveCard(card);
      }
    }
    return result;
  });
}

function socialSignInSettingOf(response) {
  if (response && response.type === "socialSignIn" && typeof response.enabled === "boolean") return response.enabled;
  if (response && response.type === "passkeyProxyStatus" && typeof response.rememberSocialSignIn === "boolean") {
    return response.rememberSocialSignIn;
  }
  return null;
}

// socialSignInStoredEnabled: undefined before loading, null for no saved value, or the saved boolean.
// socialSignInDisableCleanupPending: true until the queue and observations have been cleared.
// The session marker preserves pending cleanup across a worker restart if writing the off mirror fails.
async function finishSocialSignInDisable(queue) {
  if (!socialSignInDisableCleanupPending) return;
  if (socialSignInStoredEnabled !== false) {
    const [mirror] = await Promise.allSettled([
      writeLocalProfile({ [SOCIAL_SIGN_IN_ENABLED_KEY]: false }),
      writeSocialSignInSession(SOCIAL_SIGN_IN_DISABLE_PENDING_KEY, true),
    ]);
    if (mirror.status === "rejected") throw mirror.reason;
    socialSignInStoredEnabled = false;
  }
  await (queue || clearSocialSignInQueue());
  await clearUnconfirmedSocialSignIns([SOCIAL_SIGN_IN_UNCONFIRMED_KEY, SOCIAL_SAVE_CARD_SHOWN_KEY]);
  if (chrome.storage?.session) await writeSocialSignInSession(SOCIAL_SIGN_IN_DISABLE_PENDING_KEY);
  socialSignInDisableCleanupPending = false;
}

// Mirrors the setting into storage.local; only a change is written, so onChanged fires once per
// change.
function noteSocialSignInSetting(response, requestId) {
  const value = socialSignInSettingOf(response);
  // Locked replies omit the preference. A delayed reply to an older request cannot replace it.
  if (value === null || requestId < socialSignInSettingRequestId) return Promise.resolve();
  socialSignInSettingRequestId = requestId;
  socialSignInCheckedAt = Date.now();
  const changed = value !== socialSignInEnabledKnown;
  socialSignInEnabledKnown = value;
  if (!value && changed) {
    socialSignInDisableEpoch++;
    revokeSocialSaveCards();
  }
  const queue = !value && changed ? clearSocialSignInQueue() : undefined;
  const profile = withSocialSignInProfile(async () => {
    if (value) await loadSocialSignInPreference();
    else if (changed || socialSignInStoredEnabled !== false) socialSignInDisableCleanupPending = true;
    await finishSocialSignInDisable(queue);
    if (value && socialSignInStoredEnabled !== true) {
      await writeLocalProfile({ [SOCIAL_SIGN_IN_ENABLED_KEY]: true });
      socialSignInStoredEnabled = true;
    }
  });
  // Even when the queue removal fails, wait for the profile step to persist the disable intent.
  return Promise.allSettled([queue, profile]);
}

// A page lookup the mirror can answer without the app: the app said "off" less than a minute ago.
function socialSignInKnownOff() {
  return socialSignInEnabledKnown === false && Date.now() - socialSignInCheckedAt < SOCIAL_SIGN_IN_RECHECK_MS;
}

// Runs `step` after every queue step queued before it; a failed step never stalls the chain.
function withSocialSignInQueue(step) {
  const run = socialSignInQueueChain.then(step);
  socialSignInQueueChain = run.catch(() => {});
  return run;
}

function writeSocialSignInSession(key, value) {
  return new Promise((resolve, reject) => {
    const storage = chrome.storage?.session;
    if (!storage) { reject(new Error("Session storage is unavailable")); return; }
    const done = () => {
      if (chrome.runtime.lastError) reject(new Error("Could not write social sign-in session storage"));
      else resolve();
    };
    if (value === undefined) storage.remove([key], done);
    else storage.set({ [key]: value }, done);
  });
}

function writeSocialSignInQueue(records) {
  return writeSocialSignInSession(SOCIAL_SIGN_IN_CONFIRMATIONS_KEY, Object.keys(records).length ? records : undefined);
}

function clearSocialSignInQueue() {
  socialSignInQueueEpoch++;
  socialSignInReplayNeedsRetry = false;
  return withSocialSignInQueue(async () => {
    socialSignInQueueNeedsClear = true;
    await removeSocialSignInConfirmations();
  });
}

async function removeSocialSignInConfirmations() {
  await writeSocialSignInQueue({});
  socialSignInQueueNeedsClear = false;
}

function noteSocialSignInLockState(state) {
  if (state !== "locked" && state !== "unlocked") return;
  if (state === "locked" || state !== socialSignInLockState) socialSignInLockRevision++;
  const action = socialSignIn.queueActionForLockChange(socialSignInLockState, state);
  const relockedAfterPause = state === "locked" && socialSignInLockState === null && socialSignInReplayNeedsRetry;
  socialSignInLockState = state;
  if (action === "clear" || relockedAfterPause) return clearSocialSignInQueue();
  // Paused replay only retries on an unlocked reply. Successful page lookups carry no vault state, so records may expire.
  if (action === "flush" || (state === "unlocked" && socialSignInReplayNeedsRetry)) void flushSocialSignInQueue();
}

async function readSocialSignInQueue() {
  // Retry a failed lock or disable clear before anyone can use the old queue.
  if (socialSignInQueueNeedsClear) {
    await removeSocialSignInConfirmations();
    return {};
  }
  const stored = await readProfileStorage(chrome.storage?.session, [SOCIAL_SIGN_IN_CONFIRMATIONS_KEY]);
  return socialSignIn.prunePending(stored[SOCIAL_SIGN_IN_CONFIRMATIONS_KEY], Date.now());
}

function canReplaySocialSignIn(epoch) {
  return socialSignInLockState === "unlocked" && epoch === socialSignInQueueEpoch
    && socialSignInEnabledKnown !== false;
}

function flushSocialSignInQueue() {
  const epoch = socialSignInQueueEpoch;
  if (socialSignInFlush?.epoch === epoch) return socialSignInFlush.done;
  const flush = { epoch, done: null };
  socialSignInFlush = flush;
  socialSignInReplayNeedsRetry = false;
  flush.done = (async () => {
    await loadSocialSignInSetting();
    const live = await withSocialSignInQueue(async () => {
      if (!legacySocialSignInQueueRetired) {
        await sessionRemoveKey(SOCIAL_SIGN_IN_PENDING_KEY);
        legacySocialSignInQueueRetired = true;
      }
      if (!canReplaySocialSignIn(epoch)) return {};
      const records = await readSocialSignInQueue();
      await writeSocialSignInQueue(records);
      return records;
    });
    // Reauthorize each queued Confirm against the live profile. Neither storage chain is held
    // across a native call, so an in-flight response can apply a setting change or a lock.
    for (const [key, record] of Object.entries(live)) {
      if (!canReplaySocialSignIn(epoch)) break;
      const attempt = await sendSocialSignInConfirmation(record, () =>
        canReplaySocialSignIn(epoch) && Date.now() - record.at < socialSignIn.PENDING_TTL_MS, { queued: true });
      if (!canReplaySocialSignIn(epoch)) break;
      const { response, observation } = attempt || {};
      if (nativeConnectionUnavailable(response)) {
        socialSignInLockState = null;
        socialSignInLockRevision++;
        socialSignInReplayNeedsRetry = true;
        break;
      }
      const delivered = confirmationView(response, record);
      // Keep refusals queued without scheduling a retry. The next unlocked-to-locked transition clears them.
      if (response && !delivered) continue;
      if (delivered) {
        await clearMatchingSocialSignInObservation({ ...record, observation }, () => canReplaySocialSignIn(epoch));
      }
      await withSocialSignInQueue(async () => {
        const current = await readSocialSignInQueue();
        if (!canReplaySocialSignIn(epoch)) return;
        if (socialSignIn.samePending(current[key], record)) delete current[key];
        await writeSocialSignInQueue(current);
      });
    }
  })().catch(() => {
    if (epoch === socialSignInQueueEpoch) socialSignInReplayNeedsRetry = true;
  }).finally(() => {
    if (socialSignInFlush === flush) socialSignInFlush = null;
  });
  return flush.done;
}

function resetSocialSignInStateForTests() {
  revokeSocialSaveCards(undefined, false);
  socialSavePasskeyTargets.clear();
  socialSignInEnabledKnown = null;
  socialSignInStoredEnabled = undefined;
  socialSignInDisableCleanupPending = false;
  socialSignInCheckedAt = -Infinity;
  socialSignInNativeRequestId = 0;
  socialSignInSettingRequestId = 0;
  socialSignInDisableEpoch = 0;
  socialSignInConfirmationRevision = 0;
  socialSignInProfileChain = Promise.resolve();
  socialSignInFlush = null;
  socialSignInQueueChain = Promise.resolve();
  socialSignInQueueEpoch = 0;
  socialSignInQueueNeedsClear = false;
  socialSignInLockState = null;
  socialSignInLockRevision = 0;
  socialSignInReplayNeedsRetry = false;
  legacySocialSignInQueueRetired = false;
}

// A content script speaks for its own HTTPS top frame, as identified by Chrome.
function socialSignInPageOf(sender) {
  if (!isContentScriptSender(sender) || sender.frameId !== 0 || typeof sender.url !== "string") return null;
  return socialSignIn.isHttpsUrl(sender.url) ? sender.url : null;
}

function socialSignInPolicyReply(disableEpoch) {
  if (socialSignInEnabledKnown === false) return { type: "socialSignIn", enabled: false };
  if (disableEpoch !== socialSignInDisableEpoch || socialSignInDisableCleanupPending) return { type: "error" };
  return null;
}

function observationForHost(records, host) {
  return Object.hasOwn(records, host) ? records[host] : undefined;
}

async function lookUpSocialSignIn(url, fromPopup) {
  await loadSocialSignInSetting();
  if (!fromPopup && socialSignInKnownOff()) return { type: "socialSignIn", enabled: false };
  const disableEpoch = socialSignInDisableEpoch;
  const confirmationRevision = socialSignInConfirmationRevision;
  const host = socialSignIn.httpsHost(url);
  const sampled = await updateUnconfirmedSocialSignIns(({ records }) => observationForHost(records, host));
  const response = await sendNativeMessageWithPairing({ type: "getSocialSignIn", url });
  const scoped = socialSignIn.responseForPage(response, url);
  const view = fromPopup ? response : scoped;
  if (response?.type !== "socialSignIn") return view;
  // An older disabled reply ignored by the mirror must not turn the page off either.
  if (response.enabled === false && socialSignInEnabledKnown === true) return { type: "error" };
  if (response.enabled !== true) return view;
  const blocked = socialSignInPolicyReply(disableEpoch);
  if (blocked) return blocked;

  const reconciled = await updateUnconfirmedSocialSignIns(({ records }) => {
    const blocked = socialSignInPolicyReply(disableEpoch);
    if (blocked) return blocked;
    const observation = observationForHost(records, host);
    if (!observation) return view;
    const superseded = socialSignIn.isCredentialMethod(scoped.provider)
      && observation.lastSeen < Date.parse(response.lastUsed);
    if ((superseded || scoped.provider === observation.provider)
        && confirmationRevision === socialSignInConfirmationRevision
        && socialSignIn.sameObservation(observation, sampled)) {
      delete records[host];
      return view;
    }
    return { ...view, unconfirmed: { ...observation, host } };
  });
  return socialSignInPolicyReply(disableEpoch) || reconciled;
}

async function recordSocialSignInClick(pageUrl, { provider, clickId, clickedAt = Date.now() }) {
  if (!Number.isFinite(clickedAt) || clickedAt < 0 || clickedAt > Date.now()
    || (clickId !== undefined && !socialSignIn.isClickId(clickId))) {
    return { type: "error", message: "invalid_request" };
  }
  const disableEpoch = socialSignInDisableEpoch;
  await loadSocialSignInSetting();
  if (disableEpoch !== socialSignInDisableEpoch || socialSignInKnownOff()) {
    return socialSignInPolicyReply(disableEpoch);
  }
  const host = socialSignIn.httpsHost(pageUrl);
  const sampled = await updateUnconfirmedSocialSignIns(({ records }) => observationForHost(records, host));
  const lookup = await sendNativeMessageWithPairing({ type: "getSocialSignIn", url: pageUrl });
  const blocked = socialSignInPolicyReply(disableEpoch);
  if (blocked) return blocked;
  const scoped = socialSignIn.responseForPage(lookup, pageUrl);
  if (lookup?.enabled === true && scoped?.provider === provider) {
    const refreshed = await sendNativeMessageWithPairing(
      { type: "recordSocialSignIn", pageUrl, provider, source: "click" },
      () => socialSignInPolicyReply(disableEpoch),
    );
    const view = socialSignIn.responseForPage(refreshed, pageUrl);
    if (refreshed?.enabled === true && view?.provider === provider && sampled) {
      await updateUnconfirmedSocialSignIns(({ records }) => {
        if (!socialSignInPolicyReply(disableEpoch)
            && socialSignIn.sameObservation(observationForHost(records, host), sampled)) {
          delete records[host];
        }
      });
    }
    return socialSignInPolicyReply(disableEpoch) || view;
  }
  await updateUnconfirmedSocialSignIns((profile) => {
    if (socialSignInPolicyReply(disableEpoch) || scoped?.enabled === false || profile.neverAsk.includes(host)) return;
    const previous = observationForHost(profile.records, host);
    if (previous && previous.lastSeen > clickedAt) return;
    // Insert using the click time without pruning other hosts against that earlier clock.
    const updated = socialSignIn.addUnconfirmed({ [host]: previous }, host, provider, clickedAt, clickId);
    profile.records = socialSignIn.pruneUnconfirmed({ ...profile.records, ...updated }, profile.now);
  });
  return socialSignInPolicyReply(disableEpoch) || scoped;
}

function confirmationView(response, record) {
  const scoped = socialSignIn.responseForPage(response, record.pageUrl);
  return response?.type === "socialSignIn" && response.enabled === true
    && scoped.provider === record.observation.provider ? scoped : null;
}

function clearMatchingSocialSignInObservation(record, canClear) {
  const host = socialSignIn.httpsHost(record.pageUrl);
  return updateUnconfirmedSocialSignIns(({ records }) => {
    if (canClear() && socialSignIn.sameObservation(observationForHost(records, host), record.observation)) {
      delete records[host];
    }
  });
}

function currentSocialSignInObservation(record) {
  const host = socialSignIn.httpsHost(record.pageUrl);
  return updateUnconfirmedSocialSignIns(({ records, neverAsk }) =>
    neverAsk.includes(host) ? undefined : observationForHost(records, host));
}

// A repeat click keeps the same observation's firstSeen. It does not extend the confirmation TTL.
function matchesQueuedSocialSignInObservation(current, queued) {
  return current?.provider === queued.provider && current.firstSeen === queued.firstSeen && current.lastSeen >= queued.lastSeen;
}

async function sendSocialSignInConfirmation(record, canSend, { queued = false, card = false } = {}) {
  const stored = await readSocialSignInProfile([PAIRING_STORAGE_KEY]);
  const current = await currentSocialSignInObservation(record);
  const matches = queued ? matchesQueuedSocialSignInObservation : socialSignIn.sameObservation;
  if (!matches(current, record.observation) || !canSend(stored[PAIRING_STORAGE_KEY])) return null;
  const request = {
    type: "recordSocialSignIn", pageUrl: record.pageUrl, provider: current.provider,
    source: card ? "cardConfirm" : "confirm",
  };
  // An older bridge rejects cardConfirm instead of treating it as an unbound confirm.
  if (card) request.vaultBinding = record.vaultBinding;
  if (record.entryId !== undefined) request.entryId = record.entryId;
  const response = await sendPairedNativeMessage(request, stored[PAIRING_STORAGE_KEY]);
  if (confirmationView(response, record)) socialSignInConfirmationRevision++;
  return { response, observation: current };
}

async function queueSocialSignInConfirmation(record, tabId, disableEpoch) {
  const epoch = socialSignInQueueEpoch;
  const allowed = () => epoch === socialSignInQueueEpoch && !socialSignInPolicyReply(disableEpoch);
  const current = await currentSocialSignInObservation(record);
  if (!matchesQueuedSocialSignInObservation(current, record.observation)) return false;
  const queued = await withSocialSignInQueue(async () => {
    const records = await readSocialSignInQueue();
    if (!allowed()) return false;
    await writeSocialSignInQueue(socialSignIn.addPending(
      records, tabId, record.pageUrl, record.observation, Date.now(), record.entryId,
    ));
    return allowed();
  });
  // An unlock can arrive between the native locked reply and the session write.
  if (queued && canReplaySocialSignIn(epoch)) {
    const pendingFlush = socialSignInFlush?.done || Promise.resolve();
    void pendingFlush.then(() => {
      if (canReplaySocialSignIn(epoch)) return flushSocialSignInQueue();
    });
  }
  return queued;
}

function dismissSocialSignInObservation(pageUrl, observation, never, canDismiss) {
  const host = socialSignIn.httpsHost(pageUrl);
  return updateUnconfirmedSocialSignIns((profile) => {
    if (!socialSignIn.sameObservation(observationForHost(profile.records, host), observation) || !canDismiss()) {
      return false;
    }
    delete profile.records[host];
    if (never) profile.neverAsk = pruneSocialSignInNeverAsk([...profile.neverAsk, host]);
    return true;
  });
}

async function actOnSocialSignIn(message, pageUrl, tabId, fromPopup) {
  const host = socialSignIn.httpsHost(pageUrl);
  const invalid = { type: "error", message: "invalid_request" };
  const { action, entryId, observation } = message;
  if (!host || observation?.host !== host || !["confirm", "dismiss", "never"].includes(action)) return invalid;
  if (action === "never" && !fromPopup) return invalid;
  if (Object.hasOwn(message, "entryId")
      && (!fromPopup || action !== "confirm" || typeof entryId !== "string" || !entryId)) return invalid;
  const disableEpoch = socialSignInDisableEpoch;
  await loadSocialSignInSetting();
  const policy = () => socialSignInPolicyReply(disableEpoch);
  const blocked = policy();
  if (blocked) return blocked;
  if (action !== "confirm") {
    const dismissed = await dismissSocialSignInObservation(pageUrl, observation, action === "never", () => !policy());
    if (dismissed && fromPopup) return { type: "ok" };
    return policy() || (dismissed ? lookUpSocialSignIn(pageUrl, false) : invalid);
  }

  const { provider, firstSeen, lastSeen, clickId } = observation;
  const record = { pageUrl, observation: { provider, firstSeen, lastSeen, clickId }, entryId };
  const attempt = await sendSocialSignInConfirmation(record, () => !policy());
  if (policy()) return policy();
  if (!attempt) return invalid;
  const { response } = attempt;
  if (response.type === "locked") {
    const queued = await queueSocialSignInConfirmation(record, tabId, disableEpoch);
    return policy() || (queued ? { type: "queued" } : response);
  }
  const view = confirmationView(response, record);
  if (view) await clearMatchingSocialSignInObservation(record, () => !policy());
  return policy() || view || socialSignIn.responseForPage(response, pageUrl);
}

async function handleSocialSignInMessage(message, sender, fromPopup) {
  if (message.type === "clearSocialSignInNeverAsk") {
    await withSocialSignInProfile(() => withAutofillOfferProfile(() => withPaymentCardNeverList(() =>
      withPromptState(() => writeLocalProfile({
        [SOCIAL_SIGN_IN_NEVER_ASK_KEY]: [], [AUTOFILL_OFFER_NEVER_KEY]: [], [PAYMENT_CARD_NEVER_KEY]: [],
        [LOGIN_SAVE_NEVER_KEY]: [],
      })))));
    return { type: "ok" };
  }
  if (message.type === "getSocialSignIn") {
    const url = fromPopup ? message.url : socialSignInPageOf(sender);
    if (typeof url !== "string" || !socialSignIn.isHttpsUrl(url)) return { type: "error", message: "invalid_request" };
    // The unlocked credential list can arrive while queued confirmations are still being written.
    if (fromPopup && socialSignInFlush) await socialSignInFlush.done;
    return lookUpSocialSignIn(url, fromPopup);
  }
  const pageUrl = fromPopup ? message.pageUrl : socialSignInPageOf(sender);
  if (typeof pageUrl !== "string" || !socialSignIn.isHttpsUrl(pageUrl)) {
    return { type: "error", message: "invalid_request" };
  }
  if (message.type === "actOnSocialSignIn") {
    return actOnSocialSignIn(message, pageUrl, sender.tab?.id ?? "popup", fromPopup);
  }
  if (!socialSignIn.isProvider(message.provider)) return { type: "error", message: "invalid_request" };
  if (message.source === "click") return recordSocialSignInClick(pageUrl, message);
  // Anything but an explicit click is the weaker frame heuristic.
  const response = await sendNativeMessageWithPairing({
    type: "recordSocialSignIn", pageUrl, provider: message.provider, source: "frame",
  });
  return socialSignIn.responseForPage(response, pageUrl);
}

const loginPromptSecrets = new Map();
const pendingLoginSubmissions = new Map();
const loginSubmitClaims = new Map();
const inlineLoginSteps = new Map();
const recentlyFilledLogins = new Map();
const loginSaveSheets = new Map();
const LOGIN_SAVE_SHEET_MS = 60_000;
const LOGIN_SAVE_SHEET_UNAVAILABLE = { type: "loginSaveSheetUnavailable" };
const LOGIN_SAVE_NEVER_KEY = "loginSaveNeverHosts";
const LOGIN_COMPARE_INTERVAL_MS = 2500;
const LOGIN_LANDING_DELAY_MS = 650;
const LOGIN_LANDING_TTL_MS = 20_000;
const INLINE_LOGIN_STEP_MS = 90000;
let loginUpdateEpoch = 0;

function revokeLoginUpdates() {
  loginUpdateEpoch++;
  inlineLoginSteps.clear();
  recentlyFilledLogins.clear();
  pendingLoginSubmissions.clear();
  for (const sheet of loginSaveSheets.values()) retireLoginSaveSheet(sheet);
  for (const [id, record] of loginPromptSecrets) if (record.evaluatedLogin) loginPromptSecrets.delete(id);
  void sweepExpiredPrompts().catch(() => {});
}

function setRecentLoginRecord(map, tabId, record, ttl) {
  map.delete(tabId);
  map.set(tabId, record);
  if (map.size > 128) map.delete(map.keys().next().value);
  setTimeout(() => { if (map.get(tabId) === record) map.delete(tabId); }, ttl).unref?.();
}

async function readPrompts(now = Date.now()) {
  const raw = await sessionGetValue(promptRecords.PROMPT_STORAGE_KEY);
  const live = promptRecords.prune(raw, now).flatMap((record) => {
    if (record.kind !== "saveLogin") return [record];
    const secrets = loginPromptSecrets.get(record.id);
    return secrets ? [secrets] : [];
  });
  // Also remove legacy login records from builds that stored their passwords in session storage.
  if (raw !== undefined && (!Array.isArray(raw) || live.length !== raw.length
    || raw.some((record) => record?.kind === "saveLogin" && Object.hasOwn(record, "payload")))) await writePrompts(live);
  return live;
}

// Login passwords and bindings live only in this worker. Session storage carries the metadata
// used to refresh an already open popup and clean up records on expiry or tab closure.
async function writePrompts(list) {
  const liveIds = new Set(list.map((record) => record.id));
  for (const sheet of loginSaveSheets.values()) {
    if (!liveIds.has(sheet.promptId)) retireLoginSaveSheet(sheet);
  }
  for (const id of loginPromptSecrets.keys()) if (!liveIds.has(id)) loginPromptSecrets.delete(id);
  if (!list.length) {
    await sessionRemoveKey(promptRecords.PROMPT_STORAGE_KEY);
    await clearPromptBadge();
    syncPromptExpiryAlarm(list);
    return;
  }
  const metadata = list.map((record) => {
    if (record.kind !== "saveLogin") return record;
    const { id, kind, tabId, expiresAt } = record;
    loginPromptSecrets.set(id, record);
    return { id, kind, tabId, expiresAt };
  });
  await sessionSetValue(promptRecords.PROMPT_STORAGE_KEY, metadata);
  syncPromptExpiryAlarm(list);
}

// A setTimeout would die with the service worker, so the sweep that deletes an expired record is
// a chrome.alarms alarm armed for the soonest expiry (alarms survive worker suspension and wake
// the worker). Best effort, not a hard wall-clock guarantee: Chrome may fire an alarm up to
// ~30 s late, and nothing can run while the browser itself is suspended or closed (session
// storage is memory-only, so a browser exit drops it anyway). The record is still rejected as
// expired the moment it is read, whenever the sweep actually runs.
const PROMPT_EXPIRY_ALARM = "mypass-prompt-expiry";
function syncPromptExpiryAlarm(list) {
  if (!chrome.alarms || typeof chrome.alarms.create !== "function") return;
  try {
    if (!list.length) {
      if (typeof chrome.alarms.clear === "function") chrome.alarms.clear(PROMPT_EXPIRY_ALARM);
      return;
    }
    const soonest = Math.min(...list.map((record) => record.expiresAt));
    chrome.alarms.create(PROMPT_EXPIRY_ALARM, { when: Math.max(soonest, Date.now() + 1000) });
  } catch (_) {}
}

// Deletes expired records from storage (readPrompts persists the pruning) and re-arms the alarm for
// whatever is left. Used by the alarm and by worker start.
function sweepExpiredPrompts() {
  return withPromptState(async () => {
    const list = await readPrompts();
    if (!list.length) await clearPromptBadge();
    syncPromptExpiryAlarm(list);
  });
}

// Atomically records "this tab just opened browser UI" and tells the caller whether it was the
// first in the window. Kept in chrome.storage.session (the worker may be stopped in between) and
// serialized with the prompt records. Entries expire by themselves; a closed tab's is removed.
function claimAutoOpen(tabId, now) {
  return withPromptState(async () => {
    const stored = await sessionGetValue(PROMPT_AUTO_OPEN_KEY);
    const active = {};
    if (stored && typeof stored === "object") {
      for (const [key, at] of Object.entries(stored)) {
        if (typeof at === "number" && at <= now && now - at < PROMPT_AUTO_OPEN_MS) active[key] = at;
      }
    }
    const claimed = active[tabId] === undefined;
    if (claimed) active[tabId] = now;
    if (Object.keys(active).length) await sessionSetValue(PROMPT_AUTO_OPEN_KEY, active);
    else await sessionRemoveKey(PROMPT_AUTO_OPEN_KEY);
    return claimed;
  });
}

function showPromptBadge() {
  showPasskeyBadge(PROMPT_BADGE_TEXT);
}

// Clears only our own "!" so a pending passkey's "KEY" badge is never wiped by a prompt ending.
async function clearPromptBadge() {
  if (!chrome.action || typeof chrome.action.getBadgeText !== "function") return;
  try {
    if (await chrome.action.getBadgeText({}) === PROMPT_BADGE_TEXT) await chrome.action.setBadgeText({ text: "" });
  } catch (_) {}
}

function readAutofillSettings() {
  return new Promise((resolve) => {
    const fallback = autofillSettings.defaultAutofillSettings();
    if (!chrome.storage || !chrome.storage.local) { resolve(fallback); return; }
    chrome.storage.local.get([autofillSettings.AUTOFILL_SETTINGS_KEY], (stored) => {
      resolve(autofillSettings.normalizeAutofillSettings(stored && stored[autofillSettings.AUTOFILL_SETTINGS_KEY]));
    });
  });
}

// A content script of this extension: Chrome fills sender.tab and sender.id for it, and the url is
// the website's. An extension page opened in a tab (tabs.create) also has sender.tab, hence the
// isMyPassPage exclusion.
function isContentScriptSender(sender) {
  return !!(sender && sender.tab && sender.id === chrome.runtime.id && !isMyPassPage(sender));
}

// The two surfaces allowed to show and answer a prompt: the toolbar popup and the prompt window.
function isPromptUiSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id || typeof sender.url !== "string") return false;
  return sender.url === chrome.runtime.getURL("popup.html")
    || sender.url.split(/[?#]/)[0] === chrome.runtime.getURL("prompt.html");
}

async function isPromptTabVisible(record) {
  if (!chrome.tabs || typeof chrome.tabs.get !== "function") return true;
  try {
    const tab = await chrome.tabs.get(record.tabId);
    if (!tab || tab.active !== true) return false;
    if (chrome.windows && typeof chrome.windows.get === "function" && typeof tab.windowId === "number") {
      const owner = await chrome.windows.get(tab.windowId);
      if (owner && owner.focused === false) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

async function readLoginSaveNeverHosts() {
  const stored = await readProfileStorage(chrome.storage.local, [LOGIN_SAVE_NEVER_KEY]);
  return pruneSocialSignInNeverAsk(stored[LOGIN_SAVE_NEVER_KEY]);
}

function pendingLoginIsCurrent(record) {
  return pendingLoginSubmissions.get(record.tabId) === record && record.updateEpoch === loginUpdateEpoch
    && Date.now() < record.captureExpiresAt;
}

function mayBeLoginLanding(sourceUrl, landingUrl) {
  return socialSignIn.isHttpsUrl(landingUrl)
    && paymentCard.mayShareSite(new URL(sourceUrl).hostname, new URL(landingUrl).hostname);
}

function captureSubmittedLogin(record, currentPassword) {
  const now = Date.now();
  const claim = loginSubmitClaims.get(record.tabId);
  if (claim && now - claim.at < LOGIN_COMPARE_INTERVAL_MS) return false;
  setRecentLoginRecord(loginSubmitClaims, record.tabId, { at: now }, LOGIN_COMPARE_INTERVAL_MS);
  record.updateEpoch = loginUpdateEpoch;
  record.compareAfter = now + LOGIN_LANDING_DELAY_MS;
  record.captureExpiresAt = now + LOGIN_LANDING_TTL_MS;
  const preference = recentlyFilledLogins.get(record.tabId)
    || (inlineLoginSteps.get(record.tabId)?.filled && inlineLoginSteps.get(record.tabId));
  record.loginContext = {
    ...(typeof currentPassword === "string" && currentPassword.length > 0 && currentPassword.length <= 1024
      && { currentPassword }),
    ...(preference && now - preference.at < INLINE_LOGIN_STEP_MS
      && { preference: { id: preference.id, url: preference.url } }),
  };
  setRecentLoginRecord(pendingLoginSubmissions, record.tabId, record, LOGIN_LANDING_TTL_MS);
  // Same-document submits can finish without navigating or changing the URL. A later landing
  // document reports on its own; this first probe does not consume an unready capture.
  setTimeout(() => { void evaluateSubmittedLogin(record).catch(() => {}); }, LOGIN_LANDING_DELAY_MS).unref?.();
  return true;
}

async function evaluateSubmittedLogin(record) {
  if (!pendingLoginIsCurrent(record) || Date.now() < record.compareAfter) return;
  if (record.checking) {
    record.retryLanding = true;
    return;
  }
  record.checking = true;
  try {
    const live = await readLiveTopFrame(record.tabId, true);
    if (!pendingLoginIsCurrent(record) || !live) return;
    if (live.loginRejected || !mayBeLoginLanding(record.pageUrl, live.reportedUrl)) {
      pendingLoginSubmissions.delete(record.tabId);
      return;
    }
    if (live.loginBlocked) return;
    const { username, password } = record.payload;
    const context = { ...record.loginContext, landingUrl: live.reportedUrl };
    const decision = await sendNativeMessageWithPairing({
      type: "checkSubmittedLogin", url: record.pageUrl, username, password, context,
    }, () => pendingLoginIsCurrent(record) ? undefined : { type: "stale" });
    if (!pendingLoginIsCurrent(record)) return;
    const checked = await readLiveTopFrame(record.tabId, true);
    if (!pendingLoginIsCurrent(record) || !checked || checked.loginBlocked
      || checked.documentId !== live.documentId || checked.reportedUrl !== live.reportedUrl) return;
    pendingLoginSubmissions.delete(record.tabId);
    // An older bridge may ignore the landing context. Only an explicit binding confirms the
    // Public Suffix List check ran in Rust.
    if (decision?.type !== "loginSaveNeeded" || typeof decision.vaultBinding !== "string"
      || !decision.vaultBinding) return;
    record.evaluatedLogin = true;
    record.loginContext = context;
    record.landingDocumentId = live.documentId;
    record.vaultBinding = decision.vaultBinding;
    if (typeof decision.updateBinding === "string") record.updateBinding = decision.updateBinding;
    if (await storePrompt(record)) {
      await openMyPassPrompt({ record, badgeOnly: true });
      void sendSaveCardMessage({ tabId: record.tabId, documentId: record.landingDocumentId },
        { type: "loginSaveSheetReady" });
    }
  } finally {
    record.checking = false;
    if (record.retryLanding && pendingLoginIsCurrent(record)) {
      record.retryLanding = false;
      void evaluateSubmittedLogin(record).catch(() => {});
    }
  }
}

function reportLoginLanding(sender) {
  if (!isContentScriptSender(sender) || sender.frameId !== 0 || !sender.documentId
    || (sender.documentLifecycle && sender.documentLifecycle !== "active")) return;
  const record = pendingLoginSubmissions.get(sender.tab.id);
  if (record) void evaluateSubmittedLogin(record).catch(() => {});
}

function retireLoginSaveSheet(sheet) {
  if (!sheet || loginSaveSheets.get(sheet.tabId) !== sheet) return;
  loginSaveSheets.delete(sheet.tabId);
  clearTimeout(sheet.timer);
  void sendSaveCardMessage(sheet, { type: "loginSaveSheetDismiss", sheetId: sheet.sheetId });
}

function isLiveLoginSaveSheet(sheet) {
  return loginSaveSheets.get(sheet.tabId) === sheet && sheet.epoch === loginUpdateEpoch
    && Date.now() < sheet.deadlineMs;
}

async function loginSaveSheetBlocked(source) {
  return paymentCardSheets.has(source.tabId) || await paymentCardPriority(source);
}

async function requestLoginSaveSheet(sender) {
  const source = autofillOfferSender(sender);
  if (!source || !(await isPromptTabVisible(source))) return LOGIN_SAVE_SHEET_UNAVAILABLE;

  return withPromptState(async () => {
    const record = (await readPrompts()).find((item) => item.evaluatedLogin && item.tabId === source.tabId);
    if (!record || record.sheetOffered || record.updateEpoch !== loginUpdateEpoch
      || record.landingDocumentId !== source.documentId) return LOGIN_SAVE_SHEET_UNAVAILABLE;
    const deadlineMs = record.createdAt + LOGIN_SAVE_SHEET_MS;
    if (Date.now() >= deadlineMs) return LOGIN_SAVE_SHEET_UNAVAILABLE;
    if (await loginSaveSheetBlocked(source)) return { type: "loginSaveSheetWaiting" };
    const host = socialSignIn.httpsHost(record.pageUrl);
    const settings = await readAutofillSettings();
    if (!host || !settings.offerSaveLogin || (await readLoginSaveNeverHosts()).includes(host)
      || !(await verifySubmittedLoginPage(record, source)) || !(await isPromptTabVisible(source))) {
      return LOGIN_SAVE_SHEET_UNAVAILABLE;
    }
    if (await loginSaveSheetBlocked(source)) return { type: "loginSaveSheetWaiting" };
    const offeredAt = Date.now();
    if (offeredAt >= deadlineMs || record.updateEpoch !== loginUpdateEpoch) return LOGIN_SAVE_SHEET_UNAVAILABLE;
    const sheet = { ...source, sheetId: crypto.randomUUID(), promptId: record.id,
      offeredAt, deadlineMs, epoch: loginUpdateEpoch };
    record.sheetOffered = true;
    loginSaveSheets.set(source.tabId, sheet);
    sheet.timer = setTimeout(() => retireLoginSaveSheet(sheet), deadlineMs - offeredAt);
    sheet.timer.unref?.();
    return { type: "loginSaveSheet", sheetId: sheet.sheetId, operation: record.updateBinding ? "update" : "save",
      username: record.payload.username, host, deadlineMs };
  });
}

async function actOnLoginSaveSheet(message, sender) {
  const source = autofillOfferSender(sender);
  const sheet = source && loginSaveSheets.get(source.tabId);
  if (!sheet || !isLiveLoginSaveSheet(sheet) || message.sheetId !== sheet.sheetId
    || source.documentId !== sheet.documentId || source.pageUrl !== sheet.pageUrl
    || !["save", "never", "dismiss"].includes(message.action)) return LOGIN_SAVE_SHEET_UNAVAILABLE;
  if (message.action !== "dismiss" && (Date.now() - sheet.offeredAt < 500
    || !(await isPromptTabVisible(source)) || !(await liveTopDocument(source))
    || await loginSaveSheetBlocked(source))) return LOGIN_SAVE_SHEET_UNAVAILABLE;
  return consumePrompt({ promptId: sheet.promptId, action: message.action }, sender, sheet);
}

async function createPrompt(kind, message, sender) {
  if (!isContentScriptSender(sender)) return { type: "error", code: "prompt_unauthorized" };
  if (kind === "saveLogin" || kind === "saveTotp") {
    // The message names the page it came from; it must be the page Chrome says sent it.
    if (!urlMatch.fillTargetMatches(message.url, sender.url)) return { type: "error", code: "prompt_origin_mismatch" };
    // The settings are re-read here, not trusted from the content script: a switch turned off
    // in the popup must stop prompts even from a page that loaded before it was changed.
    const settings = await readAutofillSettings();
    if (kind === "saveLogin" && !settings.offerSaveLogin) return { type: "ok", created: false };
    if (kind === "saveTotp" && !settings.offerSaveTotp) return { type: "ok", created: false };
  }
  const payload = kind === "saveLogin"
    ? { username: message.username, password: message.password, fields: message.fields,
      usernameIsEmail: message.usernameIsEmail }
    : kind === "saveTotp" ? { otpauthOrSecret: message.otpauthOrSecret } : {};
  const record = promptRecords.create(kind, sender, payload, Date.now());
  if (!record) return { type: "error", code: "prompt_rejected" };
  const host = kind === "saveLogin" && socialSignIn.httpsHost(record.pageUrl);
  const evaluate = kind === "saveLogin" && message.evaluateLogin === true;
  if (kind === "saveLogin" && (!host || (await readLoginSaveNeverHosts()).includes(host))) {
    return { type: "ok", created: false };
  }
  if (evaluate) return { type: "ok", created: captureSubmittedLogin(record, message.currentPassword) };
  if (!(await storePrompt(record))) return { type: "ok", created: false };
  // Who may open browser UI:
  //   settings  - a trusted click on the picker row: always.
  //   saveLogin - a trusted submit that also had a live user activation (content.js), at most
  //               once per tab per PROMPT_AUTO_OPEN_MS.
  //   saveTotp  - found by the sweep with no gesture at all: never. Badge only; the card is
  //               there when the user opens the extension.
  const mayOpen = kind === "settings"
    || (kind === "saveLogin" && await claimAutoOpen(record.tabId, Date.now()));
  await openMyPassPrompt({ record, windowFallback: true, badgeOnly: !mayOpen });
  return { type: "ok", created: true };
}

async function storePrompt(record) {
  const { kind } = record;
  const host = kind === "saveLogin" && socialSignIn.httpsHost(record.pageUrl);
  let stored = true;
  await withPromptState(async () => {
    const list = await readPrompts();
    // A 2FA seed is found by the page-load / mutation sweep, so page script could keep
    // changing it. While a record for this very document is pending (possibly on screen right
    // now), the first snapshot stays; a new document (navigation) starts afresh.
    if (kind === "saveTotp" && list.some((r) => r.kind === "saveTotp" && r.tabId === record.tabId && r.documentId === record.documentId)) {
      stored = false;
      return;
    }
    if (kind === "saveLogin" && ((await readLoginSaveNeverHosts()).includes(host)
      || (record.evaluatedLogin && record.updateEpoch !== loginUpdateEpoch))) {
      stored = false;
      return;
    }
    let next = promptRecords.upsert(list, record);
    if (kind === "saveLogin") {
      const oldest = next.filter((item) => item.kind === "saveLogin").slice(0, -32);
      next = next.filter((item) => !oldest.includes(item));
    }
    await writePrompts(next);
  });
  return stored;
}

function markPromptSurface(promptId, surface) {
  return withPromptState(async () => {
    const list = await readPrompts();
    const next = list.map((record) => {
      if (record.id === promptId) return { ...record, surface };
      // The single reusable window owns only its current card. Older cards stay pending.
      if (surface === "window" && record.surface === "window") return { ...record, surface: "" };
      return record;
    });
    await writePrompts(next);
  });
}

// One window, reused. Two calls never produce two windows: the serialized check-then-create
// below sees the window the first call stored. The id is kept in chrome.storage.session because
// the worker can be terminated while the window is still open.
function openPromptWindow(record) {
  if (!chrome.windows || typeof chrome.windows.create !== "function") return Promise.resolve(false);
  return withPromptWindow(async () => {
    const existing = await sessionGetValue(PROMPT_WINDOW_KEY);
    if (typeof existing === "number" && typeof chrome.windows.update === "function") {
      try {
        const tabs = await chrome.tabs.query({ windowId: existing, active: true });
        if (!tabs[0] || typeof tabs[0].id !== "number") throw new Error("Prompt window has no active tab");
        await chrome.tabs.update(tabs[0].id, {
          url: chrome.runtime.getURL("prompt.html?prompt=" + encodeURIComponent(record.id))
        });
        await chrome.windows.update(existing, { focused: true });
        await markPromptSurface(record.id, "window");
        return true;
      } catch (_) {
        await sessionRemoveKey(PROMPT_WINDOW_KEY);
      }
    }
    try {
      const created = await chrome.windows.create({
        url: chrome.runtime.getURL("prompt.html?prompt=" + encodeURIComponent(record.id)),
        type: "popup",
        focused: true,
        width: PROMPT_WINDOW_SIZE.width,
        height: PROMPT_WINDOW_SIZE.height
      });
      if (!created || typeof created.id !== "number") return false;
      await sessionSetValue(PROMPT_WINDOW_KEY, created.id);
      await markPromptSurface(record.id, "window");
      return true;
    } catch (_) {
      return false;
    }
  });
}

// Asks the exact document that raised the prompt (tab + frame + documentId) whether it is still
// there. A navigated document gets a new documentId, so the message fails: that failure is the
// success case of this guard, the same property sendApplyFillToSender relies on. The reply's own
// url is compared with the recorded one, so a same-document pushState to another host fails too.
function verifyPromptDocument(record) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(
        record.tabId,
        { type: "promptStillValid" },
        { frameId: record.frameId, documentId: record.documentId },
        (response) => {
          if (chrome.runtime.lastError) { resolve(false); return; }
          resolve(!!response && response.type === "ok" && urlMatch.fillTargetMatches(record.pageUrl, response.url));
        }
      );
    } catch (_) {
      resolve(false);
    }
  });
}

// The live top frame of a tab, for a prompt whose source document has been replaced: what the
// current document itself reports as location.href (read by our own content script in its
// isolated world, which a page cannot answer for), and tab.url when Chrome exposes it. This
// extension has neither the `tabs` permission nor host permissions, so tab.url is only
// populated while activeTab is granted (the user opened the popup on that tab); the content
// script's report is therefore the check that always works, and tab.url must agree when present.
// A closed tab or a tab with no MyPass content script (chrome://, error page) gives null.
async function readLiveTopFrame(tabId, checkLoginRejection = false) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    return null;
  }
  if (!tab) return null;
  const frame = checkLoginRejection
    ? await chrome.webNavigation?.getFrame?.({ tabId, frameId: 0 }).catch(() => null) : null;
  if (checkLoginRejection && (!frame?.documentId || (frame.documentLifecycle && frame.documentLifecycle !== "active"))) {
    return null;
  }
  const report = await new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, { type: "promptStillValid", ...(checkLoginRejection && { checkLoginRejection }) },
        { frameId: 0, ...(frame && { documentId: frame.documentId }) }, (response) => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(response && response.type === "ok" && typeof response.url === "string" ? response : null);
      });
    } catch (_) {
      resolve(null);
    }
  });
  if (!report || (frame && frame.url !== report.url)) return null;
  return { reportedUrl: report.url, tabUrl: typeof tab.url === "string" ? tab.url : "",
    documentId: frame?.documentId, loginRejected: report.loginRejected === true,
    loginBlocked: report.loginRejected === true || report.loginFormPresent === true || report.loginLoading === true };
}

async function verifySubmittedLoginPage(record, source) {
  const live = await readLiveTopFrame(record.tabId, true);
  return !!live && !live.loginBlocked
    && (!source || (live.documentId === source.documentId && live.reportedUrl === source.pageUrl))
    && urlMatch.fillTargetMatches(record.loginContext.landingUrl, live.reportedUrl)
    && (!live.tabUrl || urlMatch.fillTargetMatches(record.loginContext.landingUrl, live.tabUrl));
}

// The page check shown before a prompt is displayed (getPrompt) and again before it is used
// (consumePrompt). Strict document binding first; only a top-frame saveLogin that lost its
// document to a navigation (the classic form POST) may fall back to "same ORIGIN, same tab, still
// within the TTL" - see promptRecords.survivesNavigation. The record keeps the URL it was
// captured on, and that URL (not the new page's) is what the native save receives.
async function verifyPromptPage(record) {
  if (record.evaluatedLogin) return verifySubmittedLoginPage(record);
  if (await verifyPromptDocument(record)) return true;
  if (!promptRecords.survivesNavigation(record)) return false;
  const live = await readLiveTopFrame(record.tabId);
  if (!live || !promptRecords.liveOriginMatches(record, live.reportedUrl)) return false;
  return !live.tabUrl || promptRecords.liveOriginMatches(record, live.tabUrl);
}

function dropPrompt(promptId) {
  return withPromptState(async () => {
    await writePrompts(promptRecords.take(await readPrompts(), promptId, Date.now()).rest);
  });
}

function classifyCredentialsForPrompt(response) {
  if (response && response.type === "credentialList" && Array.isArray(response.credentials)) return "ready";
  if (response && response.type === "locked") return "locked";
  if (response && response.type === "pairingRequired") return "pairingRequired";
  return "unavailable";
}

function accountsForView(credentials) {
  return credentials.map((credential) => ({
    id: credential.id,
    title: String(credential.title || ""),
    username: String(credential.username || ""),
    hasTotp: credential.hasTotp === true
  }));
}

// The card for a record. For a 2FA seed it also asks the app which accounts match the page, so
// the card can show "new entry", "this account" or a picker; that answer carries no secret.
async function buildPromptView(record) {
  const view = promptRecords.redactedView(record);
  view.state = "ready";
  if (record.kind === "saveTotp") {
    const response = await sendNativeMessageWithPairing({ type: "getCredentials", url: record.pageUrl });
    view.state = classifyCredentialsForPrompt(response);
    view.accounts = view.state === "ready" ? accountsForView(response.credentials) : [];
  }
  return view;
}

// The popup asks with the id of the tab it was opened for; the prompt window (not tied to one
// tab) asks for the newest prompt, preferring the id it was opened with. Records whose document
// has gone are dropped and the next one is tried, so a stale prompt is never shown.
async function getPromptForUi(message, sender) {
  if (!isPromptUiSender(sender)) return { type: "error", code: "prompt_unauthorized" };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const list = await withPromptState(() => readPrompts());
    let candidates;
    if (typeof message.tabId === "number") {
      candidates = promptRecords.forTab(list, message.tabId, Date.now());
    } else {
      candidates = promptRecords.newestFirst(list);
      const preferred = typeof message.promptId === "string" ? candidates.find((r) => r.id === message.promptId) : null;
      if (preferred) candidates = [preferred].concat(candidates.filter((r) => r !== preferred));
    }
    const record = candidates[0];
    if (!record) return { type: "noPrompt" };
    if (record.kind !== "settings" && !(await verifyPromptPage(record))) {
      await dropPrompt(record.id);
      continue;
    }
    return { type: "prompt", prompt: await buildPromptView(record) };
  }
  return { type: "noPrompt" };
}

const PROMPT_NATIVE_RESULTS = ["saveProposalAccepted", "locked", "pairingRequired", "error"];

function promptResultFor(response) {
  const type = response && PROMPT_NATIVE_RESULTS.includes(response.type) ? response.type : "error";
  const result = { type };
  if (response && typeof response.message === "string" && type === "error") result.message = response.message.slice(0, 200);
  return result;
}

function restorePrompt(record) {
  return withPromptState(async () => {
    const list = await readPrompts();
    // A newer prompt of the same (tab, kind) already replaced this one: keep the newer.
    if (list.some((r) => r.tabId === record.tabId && r.kind === record.kind)) return;
    if (promptRecords.isExpired(record, Date.now())) return;
    await writePrompts(promptRecords.upsert(list, record));
  });
}

// Take-and-delete first, validate after: the record can be used at most once, and a double click
// or two surfaces answering the same prompt cannot both save.
async function consumePrompt(message, sender, sheet) {
  if (!sheet && !isPromptUiSender(sender)) return { type: "error", code: "prompt_unauthorized" };
  if (typeof message.promptId !== "string" || !["save", "dismiss", "never"].includes(message.action)) {
    return { type: "error", code: "prompt_bad_request" };
  }
  const record = await withPromptState(async () => {
    const list = await readPrompts();
    if (sheet && !isLiveLoginSaveSheet(sheet)) return null;
    const taken = promptRecords.take(list, message.promptId, Date.now());
    await writePrompts(taken.rest);
    return taken.record;
  });
  if (!record) return { type: "error", code: "prompt_gone", message: i18n.t("promptGone") };
  if (message.action === "dismiss" || record.kind === "settings") return { type: "ok" };

  const pageStillValid = () => sheet ? verifySubmittedLoginPage(record, sheet) : verifyPromptPage(record);
  if (!(await pageStillValid()) || (sheet && sheet.epoch !== loginUpdateEpoch)) {
    return { type: "error", code: "prompt_page_changed", message: i18n.t("promptPageChangedRetry") };
  }

  if (message.action === "never") {
    const host = record.kind === "saveLogin" && socialSignIn.httpsHost(record.pageUrl);
    if (!host) return { type: "error", code: "prompt_bad_request" };
    try {
      await withPromptState(async () => {
        const hosts = await readLoginSaveNeverHosts();
        await writeLocalProfile({ [LOGIN_SAVE_NEVER_KEY]: pruneSocialSignInNeverAsk([...hosts, host]) });
      });
      return { type: "ok" };
    } catch (_) {
      await restorePrompt(record);
      return { type: "error", code: "prompt_failed" };
    }
  }

  let nativeMessage;
  if (record.kind === "saveLogin") {
    nativeMessage = {
      type: record.evaluatedLogin ? "checkSubmittedLogin" : "proposeSaveLogin", url: record.pageUrl,
      username: record.payload.username, password: record.payload.password
    };
    if (record.evaluatedLogin) {
      nativeMessage.context = { ...record.loginContext };
      if (record.updateBinding) nativeMessage.updateBinding = record.updateBinding;
      else nativeMessage.context.saveBinding = record.vaultBinding;
    }
    // A registration form's other values, checked when the record was made; the app shows them
    // for review before anything is saved.
    if (Array.isArray(record.payload.fields) && record.payload.fields.length > 0) {
      nativeMessage.extraFields = record.payload.fields;
    }
    // The username was the form's email: an Address entry made from the form gets it too.
    if (record.payload.usernameIsEmail === true) nativeMessage.usernameIsEmail = true;
  } else {
    // The chosen account must be one the app offers for this page right now; the popup's word
    // for it is not enough.
    const credentials = await sendNativeMessageWithPairing({ type: "getCredentials", url: record.pageUrl });
    const state = classifyCredentialsForPrompt(credentials);
    if (state !== "ready") {
      await restorePrompt(record);
      return promptResultFor(state === "locked" || state === "pairingRequired" ? { type: state } : credentials);
    }
    const accounts = credentials.credentials;
    let entryId;
    if (typeof message.entryId === "string") {
      if (!accounts.some((account) => account.id === message.entryId)) {
        await restorePrompt(record);
        return { type: "error", code: "prompt_bad_choice", message: i18n.t("promptBadChoice") };
      }
      entryId = message.entryId;
    } else if (accounts.length === 1) {
      entryId = accounts[0].id;
    } else if (accounts.length > 1) {
      await restorePrompt(record);
      return { type: "error", code: "prompt_choice_required", message: i18n.t("promptChoiceRequired") };
    }
    nativeMessage = { type: "proposeSaveTotp", url: record.pageUrl, otpauthOrSecret: record.payload.otpauthOrSecret };
    if (entryId !== undefined) nativeMessage.entryId = entryId;
  }
  const beforeSend = sheet ? async () => {
    if (sheet.epoch !== loginUpdateEpoch || Date.now() >= sheet.deadlineMs
      || !(await pageStillValid()) || !(await isPromptTabVisible(sheet)) || await loginSaveSheetBlocked(sheet)) {
      return { type: "error", message: "login_update_stale" };
    }
  } : undefined;
  const response = await sendNativeMessageWithPairing(nativeMessage, beforeSend);
  // Anything but an acceptance means the app did not take the proposal (locked, unpaired, not
  // running, a transient error): keep the prompt so the user can retry until it expires, rather
  // than losing a password they have not saved anywhere else.
  if (!response || response.type !== "saveProposalAccepted") {
    if (record.evaluatedLogin && (record.updateEpoch !== loginUpdateEpoch || response?.message === "login_update_stale")) {
      return { type: "error", code: "prompt_gone", message: i18n.t("promptGone") };
    }
    await restorePrompt(record);
  }
  return promptResultFor(response);
}

// Closing the prompt window dismisses what it was showing; closing a tab drops that tab's prompts.
function wirePromptCleanup() {
  if (chrome.tabs && chrome.tabs.onRemoved && typeof chrome.tabs.onRemoved.addListener === "function") {
    chrome.tabs.onRemoved.addListener((tabId) => {
      loginSubmitClaims.delete(tabId);
      pendingLoginSubmissions.delete(tabId);
      recentlyFilledLogins.delete(tabId);
      inlineLoginSteps.delete(tabId);
      withPromptState(async () => {
        await writePrompts(promptRecords.removeTab(await readPrompts(), tabId));
        const claims = await sessionGetValue(PROMPT_AUTO_OPEN_KEY);
        if (claims && typeof claims === "object" && claims[tabId] !== undefined) {
          const { [tabId]: _gone, ...rest } = claims;
          if (Object.keys(rest).length) await sessionSetValue(PROMPT_AUTO_OPEN_KEY, rest);
          else await sessionRemoveKey(PROMPT_AUTO_OPEN_KEY);
        }
      }).catch(() => {});
    });
  }
  if (chrome.windows && chrome.windows.onRemoved && typeof chrome.windows.onRemoved.addListener === "function") {
    chrome.windows.onRemoved.addListener((windowId) => {
      sessionGetValue(PROMPT_WINDOW_KEY).then(async (stored) => {
        if (stored !== windowId) return;
        await sessionRemoveKey(PROMPT_WINDOW_KEY);
        await withPromptState(async () => {
          const list = await readPrompts();
          await writePrompts(list.filter((record) => record.surface !== "window"));
        });
      }).catch(() => {});
    });
  }
  // The expiry alarm wakes a suspended worker to delete records that ran out.
  if (chrome.alarms && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === "function") {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === PROMPT_EXPIRY_ALARM) sweepExpiredPrompts().catch(() => {});
      if (alarm?.name === PAYMENT_CARD_EXPIRY_ALARM && chrome.storage?.session) void sweepPaymentCards().catch(() => {});
    });
  }
  // Sweep on worker start: expired records are dropped even if no prompt is ever opened again, and
  // the alarm is re-armed for any record that is still pending.
  sweepExpiredPrompts().catch(() => {});
}
if (typeof chrome !== "undefined" && chrome.runtime && chrome.storage) wirePromptCleanup();

const AUTOFILL_OFFER_ENABLED_KEY = "autofillOfferEnabled";
const AUTOFILL_OFFER_CHECKED_AT_KEY = "autofillOfferCheckedAt";
const AUTOFILL_OFFER_NEVER_KEY = "autofillOfferNeverHosts";
const AUTOFILL_OFFER_TTL_MS = 60_000;
const autofillOffers = new Map();
let autofillOfferProfile = Promise.resolve();
let autofillOfferPreference = { requestId: 0 };
let autofillOfferRevision = 0;
let autofillOfferMirrored;

function withAutofillOfferProfile(step) {
  const operation = autofillOfferProfile.then(step);
  autofillOfferProfile = operation.catch(() => {});
  return operation;
}

function autofillOfferRecentlyDisabled(preference) {
  const age = Date.now() - preference?.checkedAt;
  return preference?.enabled === false && age >= 0 && age < AUTOFILL_OFFER_TTL_MS;
}

async function loadAutofillOfferPreference() {
  if (autofillOfferMirrored !== undefined) return;
  const stored = await readProfileStorage(chrome.storage?.local, [
    AUTOFILL_OFFER_ENABLED_KEY, AUTOFILL_OFFER_CHECKED_AT_KEY
  ]);
  const enabled = stored[AUTOFILL_OFFER_ENABLED_KEY];
  if (typeof enabled !== "boolean") {
    autofillOfferMirrored = null;
    return;
  }
  let checkedAt = stored[AUTOFILL_OFFER_CHECKED_AT_KEY];
  if (!enabled && checkedAt === undefined) {
    // Older profiles only stored the boolean. Give it one bounded cache interval.
    checkedAt = Date.now();
    await writeLocalProfile({ [AUTOFILL_OFFER_CHECKED_AT_KEY]: checkedAt }).catch(() => {
      // Keep the bounded cache interval in memory if this profile cannot be updated.
    });
  }
  autofillOfferMirrored = { enabled, checkedAt: Number.isFinite(checkedAt) ? checkedAt : undefined };
  if (autofillOfferPreference.requestId === 0) {
    autofillOfferPreference = { ...autofillOfferMirrored, requestId: 0 };
  }
}

function readAutofillOfferHosts() {
  return readProfileStorage(chrome.storage?.local, [AUTOFILL_OFFER_NEVER_KEY]).then((stored) => {
    const hosts = stored[AUTOFILL_OFFER_NEVER_KEY];
    if (hosts === undefined) return [];
    if (!Array.isArray(hosts)) throw new Error("Invalid autofill offer exceptions");
    const unique = new Set();
    for (const host of hosts) {
      if (typeof host !== "string" || /[\s/@%?#\\]/.test(host)) throw new Error("Invalid exception host");
      const parsed = new URL(`https://${host}/`);
      if (parsed.port || (host.includes(":") && !host.endsWith("]"))) throw new Error("Invalid exception port");
      const canonical = autofillOfferHostname(parsed);
      unique.delete(canonical);
      unique.add(canonical);
    }
    return [...unique].slice(-500);
  });
}

function autofillOfferHostname(url) {
  return url.hostname.replace(/\.$/, "");
}

function revokeAutofillOffer(record, dismiss = true) {
  if (autofillOffers.get(record.tabId) !== record) return;
  autofillOffers.delete(record.tabId);
  retrySocialSaveCards({ tabId: record.tabId });
  retryCardSaves(record.tabId);
  clearTimeout(record.timer);
  if (dismiss && record.showSent) {
    try {
      void sendPasskeySheetMessage(record, {
        type: "autofillOfferDismiss", sheetId: record.sheetId
      }).catch(() => {});
    } catch (_) {
      // The recipient may have navigated or closed.
    }
  }
}

function revokeAutofillOfferInTab(tabId, documentId) {
  const record = autofillOffers.get(tabId);
  if (record && (documentId === undefined || record.documentId === documentId)) revokeAutofillOffer(record);
}

function observeAutofillOfferState(message, response, requestId, revision, current) {
  const status = response.type === "passkeyProxyStatus" && message.type === "getPasskeyProxyStatus";
  const locked = response.type === "locked" || response.type === "pairingRequired"
    || (status && (response.unlocked !== true || response.paired !== true))
    || (message.type === "lockVault" && response.type === "ok");
  if (locked || nativeConnectionUnavailable(response) || response.message === "MyPass is quitting") {
    autofillOfferRevision++;
    for (const record of autofillOffers.values()) revokeAutofillOffer(record);
    return;
  }
  if (revision !== autofillOfferRevision || requestId < autofillOfferPreference.requestId || current?.() === false) return;
  const enabled = status ? response.offerAutofillSignIn
    : message.type === "getAutofillOffer" && response.type === "autofillOffer" ? response.enabled : undefined;
  if (typeof enabled !== "boolean") return;
  autofillOfferPreference = { enabled, requestId, checkedAt: Date.now() };
  if (!enabled) {
    autofillOfferRevision++;
    for (const record of autofillOffers.values()) revokeAutofillOffer(record);
  }
  const needsMirror = () => autofillOfferMirrored?.enabled !== enabled
    || (!enabled && !autofillOfferRecentlyDisabled(autofillOfferMirrored));
  void withAutofillOfferProfile(async () => {
    if (autofillOfferPreference.enabled !== enabled || !needsMirror()) return;
    const { checkedAt } = autofillOfferPreference;
    await writeLocalProfile({
      [AUTOFILL_OFFER_ENABLED_KEY]: enabled, [AUTOFILL_OFFER_CHECKED_AT_KEY]: checkedAt
    });
    autofillOfferMirrored = { enabled, checkedAt };
  }).catch(() => {});
}

function autofillOfferSender(sender) {
  if (!isContentScriptSender(sender) || sender.frameId !== 0 || !Number.isInteger(sender.tab.id)
    || !Number.isInteger(sender.tab.windowId) || typeof sender.documentId !== "string" || !sender.documentId
    || (sender.documentLifecycle && sender.documentLifecycle !== "active")) return null;
  try {
    const url = new URL(sender.url);
    if (url.protocol !== "https:" || url.origin !== sender.origin) return null;
    return {
      tabId: sender.tab.id, windowId: sender.tab.windowId, documentId: sender.documentId,
      frameId: 0, pageUrl: sender.url, origin: url.origin, hostname: autofillOfferHostname(url)
    };
  } catch (_) {
    return null;
  }
}

function liveAutofillOffer(record) {
  return autofillOffers.get(record.tabId) === record && Date.now() < record.deadlineMs;
}

const OFFER_UNAVAILABLE = { type: "autofillOfferUnavailable" };
const OFFER_NOT_NOW = { type: "autofillOfferNotNow" };

async function autofillOfferPageRefusal(record) {
  if (!liveAutofillOffer(record)) return OFFER_UNAVAILABLE;
  const [tabs, frame, window, pending] = await Promise.all([
    new Promise((resolve) => chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
      resolve(chrome.runtime.lastError ? undefined : tabs);
    })),
    chrome.webNavigation?.getFrame?.({ tabId: record.tabId, frameId: 0 }),
    chrome.windows?.get?.(record.windowId),
    chrome.webAuthenticationProxy && readProfileStorage(chrome.storage?.session, [PENDING_KEY])
      .then((stored) => stored[PENDING_KEY])
  ]);
  if (!liveAutofillOffer(record) || frame?.url !== record.pageUrl || frame.documentId !== record.documentId
    || (frame.documentLifecycle && frame.documentLifecycle !== "active")
    || (pending?.sheet?.documentId === record.documentId && pending.sheet.tabId === record.tabId)) {
    return OFFER_UNAVAILABLE;
  }
  if (window?.focused === false || (window?.focused === true && tabs?.length === 0)) return OFFER_NOT_NOW;
  if (window?.focused !== true || tabs?.length !== 1) return OFFER_UNAVAILABLE;
  const [tab] = tabs;
  if (tab.id !== record.tabId) return OFFER_NOT_NOW;
  // The frame URL is available through webNavigation even when Chrome withholds tab.url.
  if (tab.windowId !== record.windowId || (tab.url && tab.url !== record.pageUrl)) return OFFER_UNAVAILABLE;
}

async function requestAutofillOffer(sender) {
  const source = autofillOfferSender(sender);
  if (!source || autofillOffers.has(source.tabId)) return OFFER_UNAVAILABLE;
  const record = {
    ...source, sheetId: crypto.randomUUID(), deadlineMs: Date.now() + AUTOFILL_OFFER_TTL_MS
  };
  autofillOffers.set(record.tabId, record);
  preemptSocialSaveCard(record.tabId);
  record.timer = setTimeout(() => revokeAutofillOffer(record), AUTOFILL_OFFER_TTL_MS);
  let acknowledged = false;
  try {
    const hosts = await withAutofillOfferProfile(async () => {
      await loadAutofillOfferPreference();
      return readAutofillOfferHosts();
    });
    const canLookUp = () => liveAutofillOffer(record) && !autofillOfferRecentlyDisabled(autofillOfferPreference);
    if (hosts.includes(record.hostname) || !canLookUp()) return OFFER_UNAVAILABLE;
    const refusal = await autofillOfferPageRefusal(record);
    if (refusal) return refusal;
    if (!canLookUp()) return OFFER_UNAVAILABLE;
    const response = await sendNativeMessageWithPairing(
      { type: "getAutofillOffer", url: record.pageUrl },
      () => canLookUp() ? autofillOfferPageRefusal(record) : OFFER_UNAVAILABLE,
      canLookUp
    );
    if (response === OFFER_NOT_NOW) return response;
    if (response?.type !== "autofillOffer" || response.enabled !== true || !Array.isArray(response.logins)
      || !response.logins.length) return OFFER_UNAVAILABLE;
    const recheck = await autofillOfferPageRefusal(record);
    if (recheck) return recheck;
    record.selections = new Map();
    const rows = [];
    for (const row of response.logins) {
      if (typeof row?.id !== "string" || !row.id.startsWith("offer-v1:")
        || typeof row.title !== "string" || typeof row.username !== "string") return OFFER_UNAVAILABLE;
      const selectionId = crypto.randomUUID();
      record.selections.set(selectionId, row.id);
      rows.push({ selectionId, title: row.title, username: row.username });
    }

    const ackBy = Date.now() + PASSKEY_SHEET_ACK_MS;
    let timer;
    try {
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, PASSKEY_SHEET_ACK_MS); });
      record.showSent = true;
      const ack = await Promise.race([sendPasskeySheetMessage(record, {
        type: "autofillOfferShow", sheetId: record.sheetId, pageUrl: record.pageUrl, origin: record.origin,
        hostname: record.hostname, deadlineMs: record.deadlineMs, rows
      }), timeout]);
      acknowledged = Date.now() <= ackBy && liveAutofillOffer(record)
        && ack?.type === "autofillOfferShown" && ack.sheetId === record.sheetId;
      record.acknowledged = acknowledged;
      return acknowledged ? { type: "autofillOfferShown", sheetId: record.sheetId } : OFFER_UNAVAILABLE;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (!acknowledged) revokeAutofillOffer(record);
  }
}

async function actOnAutofillOffer(message, sender) {
  const source = autofillOfferSender(sender);
  const record = autofillOffers.get(source?.tabId);
  if (!record || !liveAutofillOffer(record) || record.sheetId !== message.sheetId
    || record.documentId !== source.documentId || record.pageUrl !== source.pageUrl
    || record.windowId !== source.windowId || record.origin !== source.origin || !record.showSent) return OFFER_UNAVAILABLE;

  if (message.action === "dismiss" || message.action === "unavailable") {
    revokeAutofillOffer(record, false);
    return OFFER_UNAVAILABLE;
  }
  const never = message.action === "never";
  const id = message.action === "signIn" && record.selections.get(message.selectionId);
  if (!record.acknowledged || record.claimed || (!never && !id)) return OFFER_UNAVAILABLE;

  record.claimed = true;
  record.selections.clear();
  let dismiss = true;
  try {
    if (await autofillOfferPageRefusal(record)) return OFFER_UNAVAILABLE;
    if (never) {
      dismiss = false;
      return await withAutofillOfferProfile(async () => {
        if (await autofillOfferPageRefusal(record)) return OFFER_UNAVAILABLE;
        try {
          const hosts = await readAutofillOfferHosts();
          if (await autofillOfferPageRefusal(record)) return OFFER_UNAVAILABLE;
          await writeLocalProfile({
            [AUTOFILL_OFFER_NEVER_KEY]: [...hosts.filter((host) => host !== record.hostname), record.hostname].slice(-500)
          });
        } catch (_) {
          return { type: "autofillOfferNeverFailed" };
        }
        for (const other of autofillOffers.values()) {
          if (other !== record && other.hostname === record.hostname) revokeAutofillOffer(other);
        }
        return { type: "autofillOfferNeverSaved" };
      });
    }
    const response = await sendNativeMessageWithPairing(
      { type: "fillCredential", id, url: record.pageUrl },
      () => autofillOfferPageRefusal(record),
      () => liveAutofillOffer(record)
    );
    if (response?.type !== "credential" || !liveAutofillOffer(record)) return OFFER_UNAVAILABLE;
    await noteFilledCredential(response, record.pageUrl);
    if (await autofillOfferPageRefusal(record)) return OFFER_UNAVAILABLE;
    sendApplyFillToSender(record.tabId, record, response, record.pageUrl, { autofillOfferId: record.sheetId });
    dismiss = false;
    return { type: "autofillOfferFillSent" };
  } finally {
    revokeAutofillOffer(record, dismiss);
  }
}

const SOCIAL_SAVE_CARD_SHOWN_KEY = "socialSaveCardShown";
const SOCIAL_SAVE_CARD_CLICK_MS = socialSignIn.SAVE_CARD_CLICK_MS;
const SOCIAL_SAVE_CARD_LIFETIME_MS = 60_000;
const SOCIAL_SAVE_CARD_UNAVAILABLE = { type: "socialSaveCardUnavailable" };
const SOCIAL_SAVE_CARD_WAITING = { type: "socialSaveCardWaiting" };
const socialSaveCards = new Map();
const socialSaveWaiters = new Map();
const socialSavePasskeyTargets = new Map();

function sameSocialSaveDocument(a, b) {
  return a?.tabId === b.tabId && a?.documentId === b.documentId;
}

async function liveTopDocument(record) {
  const frame = await chrome.webNavigation?.getFrame?.({ tabId: record.tabId, frameId: 0 });
  return frame?.url === record.pageUrl && frame.documentId === record.documentId
    && (!frame.documentLifecycle || frame.documentLifecycle === "active");
}

function liveSocialSaveCard(card) {
  return socialSaveCards.get(card.tabId) === card && Date.now() < card.deadlineMs;
}

function socialSaveCardPriority(record) {
  return autofillOffers.has(record.tabId) || [...socialSavePasskeyTargets.values()]
    .some((target) => target?.tabId === record.tabId);
}

async function socialSaveCardPageStatus(record) {
  const [live, pending] = await Promise.all([
    liveTopDocument(record),
    chrome.webAuthenticationProxy && readProfileStorage(chrome.storage?.session, [PENDING_KEY])
      .then((stored) => stored[PENDING_KEY]),
  ]);
  if (!live) return SOCIAL_SAVE_CARD_UNAVAILABLE;
  if (socialSaveCardPriority(record) || pending?.sheet?.tabId === record.tabId) {
    return SOCIAL_SAVE_CARD_WAITING;
  }
}

function socialSaveCardContender(record) {
  return [...socialSaveCards.values()].some((card) =>
    card !== record && liveSocialSaveCard(card) && card.host === record.host
    && socialSignIn.sameObservation(card.observation, record.observation));
}

function socialSaveClickIsRecent(observation, now = Date.now()) {
  return !!observation && now - observation.lastSeen <= SOCIAL_SAVE_CARD_CLICK_MS;
}

function socialSaveReceipts(receipts, records, neverAsk, now) {
  // Start with the capped observations so receipts for dismissed or replaced clicks
  // cannot crowd out a receipt for a current click.
  const eligible = Object.entries(records).filter(([host, observation]) =>
    socialSaveClickIsRecent(observation, now) && !neverAsk.includes(host));
  const currentHosts = Object.fromEntries(eligible.map(([host]) => [host, observationForHost(receipts, host)]));
  const normalized = socialSignIn.pruneUnconfirmed(currentHosts, now);
  return Object.fromEntries(eligible.filter(([host, observation]) =>
    socialSignIn.sameObservation(observationForHost(normalized, host), observation)));
}

function readSocialSaveReceipt(host) {
  return withSocialSignInProfile(async () => {
    const stored = await readSocialSignInProfile([SOCIAL_SAVE_CARD_SHOWN_KEY]);
    const receipt = observationForHost(stored[SOCIAL_SAVE_CARD_SHOWN_KEY] ?? {}, host);
    const now = Date.now();
    const normalized = observationForHost(socialSignIn.pruneUnconfirmed({ [host]: receipt }, now), host);
    return socialSaveClickIsRecent(normalized, now) ? normalized : undefined;
  });
}

function sendSaveCardMessage(record, message) {
  // A retired or replaced document may no longer be reachable.
  try {
    return Promise.resolve(sendPasskeySheetMessage(record, message)).catch(() => undefined);
  } catch (_) {
    return Promise.resolve();
  }
}

function dropSocialSaveWaiter(waiter) {
  if (!waiter || socialSaveWaiters.get(waiter.tabId) !== waiter) return;
  socialSaveWaiters.delete(waiter.tabId);
  clearTimeout(waiter.timer);
}

function retireSocialSaveCard(card, reason, dismiss = true) {
  if (!card || socialSaveCards.get(card.tabId) !== card) return;
  socialSaveCards.delete(card.tabId);
  card.locked = reason === "locked";
  clearTimeout(card.timer);
  clearTimeout(card.ackTimer);
  card.endRequest(card.parked ? SOCIAL_SAVE_CARD_WAITING : SOCIAL_SAVE_CARD_UNAVAILABLE);
  if (dismiss && card.cardId && !(card.locked && card.claimed === "save")) {
    void sendSaveCardMessage(card, {
      type: "socialSaveCardDismiss", cardId: card.cardId, ...(reason && { reason }),
    });
  }
  if (card.observation) retrySocialSaveCards({ host: card.host });
  else if (socialSaveWaiters.has(card.tabId)) retrySocialSaveCards({ tabId: card.tabId });
  retryCardSaves(card.tabId);
}

function revokeSocialSaveCards(reason, dismiss = true) {
  for (const waiter of socialSaveWaiters.values()) dropSocialSaveWaiter(waiter);
  for (const card of socialSaveCards.values()) retireSocialSaveCard(card, reason, dismiss);
}

function observeSocialSaveCardAvailability(message, response) {
  const locked = socialSignInVaultState(message, response) === "locked";
  const unpaired = response.type === "pairingRequired"
    || (response.type === "passkeyProxyStatus" && response.paired === false);
  if (locked || unpaired || nativeConnectionUnavailable(response) || response.message === "MyPass is quitting") {
    revokeSocialSaveCards(locked ? "locked" : undefined);
  }
}

function parkSocialSaveCard(card) {
  if (liveSocialSaveCard(card) && !card.visibilityReported && socialSaveClickIsRecent(card.observation)) {
    dropSocialSaveWaiter(socialSaveWaiters.get(card.tabId));
    const { tabId, documentId, pageUrl, origin, host, observation } = card;
    const waiter = { tabId, documentId, pageUrl, origin, host, observation };
    socialSaveWaiters.set(tabId, waiter);
    waiter.timer = setTimeout(() => dropSocialSaveWaiter(waiter),
      observation.lastSeen + SOCIAL_SAVE_CARD_CLICK_MS + 1 - Date.now());
    card.parked = true;
  }
  retireSocialSaveCard(card);
}

function preemptSocialSaveCard(tabId) {
  const card = socialSaveCards.get(tabId);
  if (card?.observation) parkSocialSaveCard(card);
}

function reserveSocialSavePasskeyTarget(requestId, target) {
  socialSavePasskeyTargets.set(requestId, target);
  preemptSocialSaveCard(target.tabId);
}

function releaseSocialSavePasskeyTarget(requestId) {
  socialSavePasskeyTargets.delete(requestId);
  // A recovered sheet may be in session storage without an in-memory target.
  retrySocialSaveCards({});
  retryCardSaves();
}

function retrySocialSaveCards({ tabId, host }) {
  // Release may happen inside a profile or passkey transaction. Do not send retry
  // messages until those queues can service a fresh request.
  for (const waiter of socialSaveWaiters.values()) {
    if ((tabId !== undefined && waiter.tabId !== tabId) || (host !== undefined && waiter.host !== host)) continue;
    void Promise.all([passkeyStateQueue, socialSignInProfileChain]).then(async () => {
      if (socialSaveWaiters.get(waiter.tabId) !== waiter) return;
      const status = await socialSaveCardPageStatus(waiter);
      const current = await currentSocialSignInObservation(waiter);
      const receipt = await readSocialSaveReceipt(waiter.host);
      if (socialSaveWaiters.get(waiter.tabId) !== waiter) return;
      if (status === SOCIAL_SAVE_CARD_UNAVAILABLE || !socialSaveClickIsRecent(waiter.observation)
        || !socialSignIn.sameObservation(current, waiter.observation)
        || socialSignIn.sameObservation(receipt, waiter.observation)) {
        dropSocialSaveWaiter(waiter);
        return;
      }
      if (waiter.notified || status === SOCIAL_SAVE_CARD_WAITING || socialSaveCardPriority(waiter)
        || socialSaveCards.has(waiter.tabId) || socialSaveCardContender(waiter)) return;
      // The page can queue this retry while hidden or while a request is in flight.
      // Keep the waiter until its observation is claimed.
      waiter.notified = true;
      void sendSaveCardMessage(waiter, {
        type: "socialSaveCardRetry", pageUrl: waiter.pageUrl, origin: waiter.origin,
      });
    }).catch(() => dropSocialSaveWaiter(waiter));
  }
}

async function requestSocialSaveCard({ trigger, observation: expectedObservation }, sender) {
  const source = autofillOfferSender(sender);
  if (!source || !trigger) return SOCIAL_SAVE_CARD_UNAVAILABLE;
  const earlier = socialSaveCards.get(source.tabId);
  if (earlier && liveSocialSaveCard(earlier)) return SOCIAL_SAVE_CARD_UNAVAILABLE;
  retireSocialSaveCard(earlier);
  const host = socialSignIn.httpsHost(source.pageUrl);
  if (!host) return SOCIAL_SAVE_CARD_UNAVAILABLE;
  const card = { ...source, host, deadlineMs: Infinity };
  card.requestEnded = new Promise((resolve) => { card.endRequest = resolve; });
  // Track the document even while loading the profile so a navigation or lock can
  // invalidate the request before it has an observation.
  socialSaveCards.set(card.tabId, card);
  const preparation = prepareSocialSaveCard(card, trigger, expectedObservation);
  return Promise.race([preparation, card.requestEnded]);
}

async function prepareSocialSaveCard(card, trigger, expectedObservation) {
  let mounted = false;
  try {
    await loadSocialSignInSetting();
    if (!liveSocialSaveCard(card) || socialSignInKnownOff()) return SOCIAL_SAVE_CARD_UNAVAILABLE;
    const observation = await currentSocialSignInObservation(card);
    const receipt = await readSocialSaveReceipt(card.host);
    if (!liveSocialSaveCard(card) || !socialSignIn.matchesSaveCardTrigger(observation, trigger, Date.now())
      || socialSignIn.sameObservation(receipt, observation)) {
      return SOCIAL_SAVE_CARD_UNAVAILABLE;
    }

    const waiter = socialSaveWaiters.get(card.tabId);
    const matchesWaiter = waiter && sameSocialSaveDocument(card, waiter) && card.pageUrl === waiter.pageUrl
      && socialSignIn.sameObservation(observation, waiter.observation);
    if (expectedObservation !== undefined && !socialSignIn.sameObservation(observation, expectedObservation)) {
      // Storage can change after the page reads it. Re-arm a current waiter
      // without claiming it on behalf of the stale request.
      if (matchesWaiter) waiter.notified = false;
      return SOCIAL_SAVE_CARD_UNAVAILABLE;
    }
    if (matchesWaiter) dropSocialSaveWaiter(waiter);

    card.observation = observation;
    card.deadlineMs = observation.lastSeen + SOCIAL_SAVE_CARD_CLICK_MS + 1;
    card.timer = setTimeout(() => retireSocialSaveCard(card), card.deadlineMs - Date.now());
    if (socialSaveCardContender(card)) {
      parkSocialSaveCard(card);
      return SOCIAL_SAVE_CARD_WAITING;
    }

    const pageRefusal = async () => {
      const status = await socialSaveCardPageStatus(card);
      if (!liveSocialSaveCard(card)) return SOCIAL_SAVE_CARD_UNAVAILABLE;
      if (status === SOCIAL_SAVE_CARD_WAITING) parkSocialSaveCard(card);
      return status;
    };
    const refusal = await pageRefusal();
    if (refusal) return refusal;
    const response = await sendNativeMessageWithPairing({ type: "getSocialSignIn", url: card.pageUrl, forSaveCard: true },
      (secret) => !secret || !liveSocialSaveCard(card) ? SOCIAL_SAVE_CARD_UNAVAILABLE : pageRefusal(),
      () => liveSocialSaveCard(card) && !socialSaveCardPriority(card));
    if (response?.type !== "socialSignIn" || response.enabled !== true || response.hasMatchingLogin !== false
      || typeof response.vaultBinding !== "string" || !response.vaultBinding
      || !liveSocialSaveCard(card)) return SOCIAL_SAVE_CARD_UNAVAILABLE;
    const finalRefusal = await pageRefusal();
    if (finalRefusal) return finalRefusal;
    const current = await currentSocialSignInObservation(card);
    if (!liveSocialSaveCard(card) || socialSignInEnabledKnown !== true
      || !socialSignIn.sameObservation(current, observation)) return SOCIAL_SAVE_CARD_UNAVAILABLE;

    clearTimeout(card.timer);
    card.vaultBinding = response.vaultBinding;
    card.cardId = crypto.randomUUID();
    card.deadlineMs = Date.now() + SOCIAL_SAVE_CARD_LIFETIME_MS;
    card.timer = setTimeout(() => retireSocialSaveCard(card), SOCIAL_SAVE_CARD_LIFETIME_MS);
    const ackBy = Date.now() + PASSKEY_SHEET_ACK_MS;
    const timeout = new Promise((resolve) => { card.ackTimer = setTimeout(resolve, PASSKEY_SHEET_ACK_MS); });
    const ack = await Promise.race([timeout, card.requestEnded, sendSaveCardMessage(card, {
      type: "socialSaveCardShow", cardId: card.cardId, pageUrl: card.pageUrl, origin: card.origin,
      host: card.host, provider: observation.provider, deadlineMs: card.deadlineMs, observation,
    })]);
    mounted = Date.now() <= ackBy && liveSocialSaveCard(card)
      && ack?.type === "socialSaveCardMounted" && ack.cardId === card.cardId;
    return mounted ? { type: "socialSaveCardMounted" } : SOCIAL_SAVE_CARD_UNAVAILABLE;
  } finally {
    clearTimeout(card.ackTimer);
    if (!mounted) retireSocialSaveCard(card);
  }
}

function boundSocialSaveCard(message, sender) {
  const source = autofillOfferSender(sender);
  const card = socialSaveCards.get(source?.tabId);
  if (!card?.cardId || message.cardId !== card.cardId || !sameSocialSaveDocument(source, card)
    || source.origin !== card.origin || source.pageUrl !== card.pageUrl || source.windowId !== card.windowId) return null;
  if (!liveSocialSaveCard(card)) {
    retireSocialSaveCard(card);
    return null;
  }
  return card;
}

async function noteSocialSaveCardVisible(message, sender) {
  const card = boundSocialSaveCard(message, sender);
  if (!card || card.claimed) return SOCIAL_SAVE_CARD_UNAVAILABLE;
  // The panel has been seen. Priority can still close it while the receipt is
  // pending, but must not park it for another show.
  card.visibilityReported = true;
  return withSocialSignInProfile(async () => {
    try {
      const status = await socialSaveCardPageStatus(card);
      if (status) retireSocialSaveCard(card);
      if (status === SOCIAL_SAVE_CARD_UNAVAILABLE) {
        return SOCIAL_SAVE_CARD_UNAVAILABLE;
      }
      const reply = () => liveSocialSaveCard(card) && !card.claimed
        ? { type: "ok" } : SOCIAL_SAVE_CARD_UNAVAILABLE;
      if (card.receiptStored) return reply();

      const stored = await readSocialSignInProfile([
        SOCIAL_SIGN_IN_UNCONFIRMED_KEY, SOCIAL_SIGN_IN_NEVER_ASK_KEY, SOCIAL_SAVE_CARD_SHOWN_KEY,
      ]);
      const now = Date.now();
      const records = socialSignIn.pruneUnconfirmed(stored[SOCIAL_SIGN_IN_UNCONFIRMED_KEY], now);
      const neverAsk = pruneSocialSignInNeverAsk(stored[SOCIAL_SIGN_IN_NEVER_ASK_KEY]);
      if (neverAsk.includes(card.host)
        || !socialSignIn.sameObservation(observationForHost(records, card.host), card.observation)) {
        retireSocialSaveCard(card);
        return SOCIAL_SAVE_CARD_UNAVAILABLE;
      }
      const receipts = socialSaveReceipts(stored[SOCIAL_SAVE_CARD_SHOWN_KEY] ?? {}, records, neverAsk, now);
      const next = socialSignIn.pruneUnconfirmed({ ...receipts, [card.host]: card.observation }, now);
      if (!socialSignIn.sameObservation(observationForHost(next, card.host), card.observation)) {
        retireSocialSaveCard(card);
        return SOCIAL_SAVE_CARD_UNAVAILABLE;
      }
      await writeLocalProfile({ [SOCIAL_SAVE_CARD_SHOWN_KEY]: next });
      card.receiptStored = true;
      return reply();
    } catch (_) {
      retireSocialSaveCard(card);
      return SOCIAL_SAVE_CARD_UNAVAILABLE;
    }
  });
}

async function actOnSocialSaveCard(message, sender) {
  const card = boundSocialSaveCard(message, sender);
  const { action } = message;
  if (!card || card.claimed || !["save", "never", "notNow", "close", "unavailable"].includes(action)
    || ((action === "save" || action === "never") && !card.receiptStored)) return SOCIAL_SAVE_CARD_UNAVAILABLE;

  card.claimed = action;
  const permitted = () => liveSocialSaveCard(card) && !socialSaveCardPriority(card) && socialSignInEnabledKnown === true;
  const refused = () => card.locked && action === "save" ? { type: "locked" } : SOCIAL_SAVE_CARD_UNAVAILABLE;
  try {
    if (action === "close" || action === "unavailable") {
      return await liveTopDocument(card) && liveSocialSaveCard(card)
        ? { type: "ok" } : SOCIAL_SAVE_CARD_UNAVAILABLE;
    }
    const status = await socialSaveCardPageStatus(card);
    if (status || !permitted()) return refused();
    if (action !== "save") {
      const dismissed = await dismissSocialSignInObservation(card.pageUrl, card.observation, action === "never", permitted);
      return dismissed && permitted() ? { type: "ok" } : refused();
    }

    const attempt = await sendSocialSignInConfirmation(card, (secret) => Boolean(secret) && permitted(), { card: true });
    if (["locked", "socialSignInStale"].includes(attempt?.response?.type)) return { type: "locked" };
    if (!permitted() || !confirmationView(attempt?.response, card)) return refused();
    await clearMatchingSocialSignInObservation(card, permitted);
    return permitted() ? { type: "ok" } : refused();
  } catch (_) {
    return refused();
  } finally {
    retireSocialSaveCard(card, undefined, false);
  }
}

// --- Payment cards: pending capture and save card ---

const PAYMENT_CARD_PENDING_KEY = "paymentCardPending";
// The last vault state the worker observed, beside the captures it governs, so a lock observed
// after the worker was suspended still clears a capture taken while unlocked.
const PAYMENT_CARD_LOCK_KEY = "paymentCardLockState";
const PAYMENT_CARD_NEVER_KEY = "paymentCardNeverSites";
const PAYMENT_CARD_EXPIRY_ALARM = "mypass-payment-card-expiry";
const CARD_CAPTURE_REFUSED = { type: "cardCaptureRefused" };
const CARD_SAVE_UNAVAILABLE = { type: "cardSaveUnavailable" };
const CARD_SAVE_WAITING = { type: "cardSaveWaiting" };
const CARD_SAVE_ACTIONS = ["save", "never", "notNow", "close", "unavailable", "preempted"];
let paymentCardPending;
let paymentCardStored = false;
let paymentCardStoreQueue = Promise.resolve();
let paymentCardNeverQueue = Promise.resolve();
let paymentCardLockState = null;
// A lock observed before the store could read the persisted state. It survives failed reads
// and is applied to the state the store recovers, so a later unlock cannot revive a capture.
let paymentCardLockUnapplied = false;
// The lock time of the picker close notice sent or pending in this locked period, or false.
let paymentCardPickerNotice = false;
let paymentCardRevision = 0;
const paymentCardSheets = new Map();
const paymentCardWaiters = new Map();

function withPaymentCardStore(step, { clearing = false } = {}) {
  const operation = paymentCardStoreQueue.then(async () => {
    if (!paymentCardPending) {
      const read = readProfileStorage(chrome.storage?.session, [PAYMENT_CARD_PENDING_KEY, PAYMENT_CARD_LOCK_KEY]);
      const stored = await (clearing ? read.catch(() => null) : read);
      // When a clear cannot read storage, still attempt to remove the key.
      paymentCardStored = !stored || Object.hasOwn(stored, PAYMENT_CARD_PENDING_KEY);
      paymentCardPending = stored?.[PAYMENT_CARD_PENDING_KEY] ?? {};
      const lockState = stored?.[PAYMENT_CARD_LOCK_KEY];
      if (["locked", "unlocked", "clearing"].includes(lockState)) paymentCardLockState = lockState;
      // Only a persisted "locked" proves the captures postdate the observed lock. An unknown
      // or unreadable state fails closed.
      if (paymentCardLockUnapplied && lockState !== "locked") {
        retirePaymentCardSheets("locked");
        paymentCardLockState = "clearing";
      }
      paymentCardLockUnapplied = false;
    }
    if (paymentCardLockState === "clearing") await finishPaymentCardLockCleanup();
    return step(paymentCardPending);
  });
  paymentCardStoreQueue = operation.catch(() => {});
  return operation;
}

async function persistPaymentCards(records) {
  const deadlines = Object.values(records).map((record) => record.capturedAt + paymentCard.PENDING_TTL_MS);
  if (deadlines.length || paymentCardStored) {
    await new Promise((resolve, reject) => {
      const written = () => {
        if (chrome.runtime.lastError) reject(new Error("Could not write pending payment cards"));
        else resolve();
      };
      if (deadlines.length) chrome.storage.session.set({ [PAYMENT_CARD_PENDING_KEY]: records }, written);
      else chrome.storage.session.remove(PAYMENT_CARD_PENDING_KEY, written);
    });
    paymentCardStored = deadlines.length > 0;
  }
  try {
    if (deadlines.length) {
      await chrome.alarms?.create?.(PAYMENT_CARD_EXPIRY_ALARM, {
        when: Math.max(Math.min(...deadlines), Date.now() + 1000),
      });
    } else {
      await chrome.alarms?.clear?.(PAYMENT_CARD_EXPIRY_ALARM);
    }
  } catch (_) {
    // Landing and startup still reject an expired record if the alarm cannot be armed.
  }
}

function setPaymentCardPending(records) {
  paymentCardPending = records;
  for (const [tabId, id] of paymentCardWaiters) {
    if (records[tabId]?.id !== id) paymentCardWaiters.delete(tabId);
  }
}

// Invalidate the in-memory copy before writing a removal. A failing storage write
// cannot make the same worker show a discarded capture. The next sweep retries it.
function replacePaymentCards(records) {
  setPaymentCardPending(records);
  return persistPaymentCards(records);
}

async function removePendingPaymentCard(records, tabId) {
  const remaining = { ...records };
  delete remaining[tabId];
  await replacePaymentCards(remaining);
}

async function readPaymentCardPreferences() {
  const settingsKey = autofillSettings.AUTOFILL_SETTINGS_KEY;
  const stored = await readProfileStorage(chrome.storage?.local, [settingsKey, PAYMENT_CARD_NEVER_KEY]);
  const sites = stored[PAYMENT_CARD_NEVER_KEY];
  return {
    enabled: autofillSettings.normalizeAutofillSettings(stored[settingsKey]).showCards,
    neverSites: Array.isArray(sites) ? sites.filter((site) => typeof site === "string" && site) : [],
  };
}

function normalizedCapturedHolder(value) {
  if (typeof value !== "string") return "";
  // Keep word boundaries from whitespace controls such as tabs. Rust's is_clean_line
  // rejects control and format characters and counts Unicode scalar values.
  const holder = value.replace(/\p{White_Space}/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/ +/g, " ").trim();
  return /\p{Cs}/u.test(holder) || [...holder].length > CARD_HOLDER_MAX ? "" : holder;
}

async function capturePaymentCard(message, sender) {
  const source = autofillOfferSender(sender);
  if (!source || message.url !== source.pageUrl || !paymentCard.pathKey(source.pageUrl)) return CARD_CAPTURE_REFUSED;
  return withPaymentCardStore(async (records) => {
    const { enabled, neverSites } = await readPaymentCardPreferences();
    if (!enabled) return CARD_CAPTURE_REFUSED;
    const { expiry } = message;
    if (!paymentCard.isPlausibleCardNumber(message.number)
      || typeof expiry !== "string"
      || (expiry !== "" && (expiry.length !== 5 || !/^(0[1-9]|1[0-2])\/\d{2}$/.test(expiry)))) {
      return CARD_CAPTURE_REFUSED;
    }
    if (paymentCard.isNeverSite(neverSites, source.hostname)) return CARD_CAPTURE_REFUSED;
    const { tabId, documentId, pageUrl: checkoutUrl, hostname: checkoutHost } = source;
    const capturedAt = Date.now();
    const record = {
      id: crypto.randomUUID(), tabId, documentId, checkoutUrl, checkoutHost,
      number: paymentCard.cardDigits(message.number), holder: normalizedCapturedHolder(message.holder), expiry, capturedAt,
    };
    const recent = Object.values(records).filter((previous) =>
      previous.tabId !== tabId && capturedAt - previous.capturedAt < paymentCard.PENDING_TTL_MS);
    recent.sort((a, b) => a.capturedAt - b.capturedAt);
    const kept = [...recent.slice(1 - paymentCard.PENDING_TAB_LIMIT), record];
    const updated = Object.fromEntries(kept.map((card) => [card.tabId, card]));
    await persistPaymentCards(updated);
    setPaymentCardPending(updated);
    return { type: "ok" };
  });
}

function retireCardSaveSheet(sheet, reason, dismiss = true, expired = false) {
  if (!sheet || paymentCardSheets.get(sheet.tabId) !== sheet) return;
  paymentCardSheets.delete(sheet.tabId);
  sheet.retired = reason ?? true;
  clearTimeout(sheet.timer);
  sheet.cancelMount?.();
  // A mounted sheet's lifetime ends its capture too, whichever retirement (timer, action,
  // navigation, tab removal or a replacing request) sees the deadline first: the card is not
  // offered again. A sheet that never mounted leaves the capture to its own 10-minute lifetime.
  if (expired || (sheet.mounted && Date.now() >= sheet.deadlineMs)) {
    void withPaymentCardStore((records) => {
      if (records[sheet.tabId]?.id === sheet.pendingId) return removePendingPaymentCard(records, sheet.tabId);
    }).catch(() => {});
  }
  // The number leaves with the sheet. A claimed action already holds what it sends.
  sheet.number = undefined;
  sheet.holder = undefined;
  // A claimed sheet closes on its action's reply.
  if (dismiss && !sheet.claimed) void sendSaveCardMessage(sheet, {
    type: "cardSaveDismiss", cardId: sheet.cardId, ...(reason && { reason }),
  });
}

// A sheet stays bound to its document while the page rewrites only the query or fragment,
// as a thank-you page often does right after it loads.
function sameCardSaveRoute(sheet, source) {
  return sheet.tabId === source.tabId && sheet.documentId === source.documentId && sheet.origin === source.origin
    && paymentCard.pathKey(sheet.pageUrl) === paymentCard.pathKey(source.pageUrl);
}

// A request from another document or path replaces a sheet that the navigation event has
// not retired yet.
function currentCardSaveSheet(source) {
  const sheet = paymentCardSheets.get(source.tabId);
  if (!sheet || sameCardSaveRoute(sheet, source)) return sheet;
  retireCardSaveSheet(sheet);
  return undefined;
}

function retirePaymentCardSheets(reason) {
  for (const sheet of paymentCardSheets.values()) retireCardSaveSheet(sheet, reason);
  paymentCardWaiters.clear();
}

function clearPaymentCards(reason) {
  revokeCardAuthorization();
  retirePaymentCardSheets(reason);
  if (!chrome.storage?.session) return;
  return withPaymentCardStore(() => replacePaymentCards({}), { clearing: true });
}

function persistPaymentCardLockState(state) {
  return new Promise((resolve, reject) => {
    chrome.storage.session.set({ [PAYMENT_CARD_LOCK_KEY]: state }, () => {
      if (chrome.runtime.lastError) reject(new Error("Could not write the payment card lock state"));
      else resolve();
    });
  });
}

async function finishPaymentCardLockCleanup() {
  // Journal the invalidation before removing the capture. A restarted worker must finish
  // this transition before it can read or accept a capture, even if the vault has unlocked.
  await persistPaymentCardLockState("clearing");
  await replacePaymentCards({});
  await persistPaymentCardLockState("locked");
  paymentCardLockState = "locked";
}

async function notifyPaymentCardPickersLocked(lockedAt) {
  // An open picker can outlive this worker. Broadcast only a close signal to top frames,
  // including when the first reply after startup reports a locked vault. The lock time lets
  // a notice delayed past an unlock close only the rows asked for before that lock.
  let tabs;
  try {
    tabs = await chrome.tabs?.query?.({});
  } catch (_) {
    // Keep the notice pending: the next locked reply, such as the status refresh, retries it.
    if (paymentCardPickerNotice === lockedAt) paymentCardPickerNotice = false;
    return;
  }
  await Promise.allSettled((tabs ?? []).filter(({ id }) => Number.isInteger(id)).map(async ({ id }) =>
    chrome.tabs.sendMessage(id, { type: "cardPickerLocked", lockedAt }, { frameId: 0 })));
}

function notePaymentCardLockState(state) {
  if (state !== "locked" && state !== "unlocked") return;
  // Any lock rejects an earlier lookup's, list's or fill's reply at once, even while the
  // transition below waits for the store.
  if (state === "locked") {
    revokeCardAuthorization();
    if (paymentCardPending === undefined) paymentCardLockUnapplied = true;
    if (!paymentCardPickerNotice) {
      const lockedAt = Date.now();
      paymentCardPickerNotice = lockedAt;
      void notifyPaymentCardPickersLocked(lockedAt).catch(() => {});
    }
  } else {
    paymentCardPickerNotice = false;
  }
  if (!chrome.storage?.session) {
    const previous = paymentCardLockState;
    paymentCardLockState = state;
    if (state === "locked" && previous === "unlocked") retirePaymentCardSheets("locked");
    return;
  }
  // The transition runs in the capture store's order. A failed clear leaves it in
  // "clearing", so the next store operation retries before using any captures.
  return withPaymentCardStore(async () => {
    const previous = paymentCardLockState;
    if (state === "locked" && previous === "unlocked") {
      retirePaymentCardSheets("locked");
      paymentCardLockState = "clearing";
      await finishPaymentCardLockCleanup();
    } else if (previous !== state) {
      paymentCardLockState = state;
      await persistPaymentCardLockState(state);
    }
  });
}

function sweepPaymentCards() {
  return withPaymentCardStore((records) => {
    const now = Date.now();
    const active = Object.entries(records).filter(([, card]) => now - card.capturedAt < paymentCard.PENDING_TTL_MS);
    return replacePaymentCards(Object.fromEntries(active));
  });
}

async function paymentCardPriority(source) {
  const { [PENDING_KEY]: pending } = await readProfileStorage(chrome.storage.session, [PENDING_KEY]);
  const socialCard = socialSaveCards.get(source.tabId);
  return pending?.sheet?.tabId === source.tabId || socialSaveCardPriority(source)
    || (socialCard && liveSocialSaveCard(socialCard));
}

function waitForCardSave(record) {
  paymentCardWaiters.set(record.tabId, record.id);
  return CARD_SAVE_WAITING;
}

function retryCardSaves(tabId) {
  for (const [waitingTabId, id] of paymentCardWaiters) {
    if (tabId !== undefined && tabId !== waitingTabId) continue;
    void withPaymentCardStore(async (records) => {
      const pending = records[waitingTabId];
      if (paymentCardWaiters.get(waitingTabId) !== id || pending?.id !== id) return;
      if (await paymentCardPriority(pending)) return;
      const frame = await chrome.webNavigation?.getFrame?.({ tabId: waitingTabId, frameId: 0 });
      if (paymentCardWaiters.get(waitingTabId) !== id) return;
      paymentCardWaiters.delete(waitingTabId);
      if (!frame?.documentId || (frame.documentLifecycle && frame.documentLifecycle !== "active")
        || paymentCard.landingVerdict(pending, frame.url, Date.now()) !== "candidate") return;
      void sendSaveCardMessage({ tabId: waitingTabId, documentId: frame.documentId }, {
        type: "cardSaveRetry", pageUrl: frame.url, origin: new URL(frame.url).origin,
      });
    }).catch(() => {});
  }
}

async function requestCardSave(message, sender) {
  const source = autofillOfferSender(sender);
  if (!source || message.url !== source.pageUrl) return CARD_SAVE_UNAVAILABLE;
  const { tabId } = source;
  const revision = paymentCardRevision;
  const stillCurrent = () => revision === paymentCardRevision;
  const pending = await withPaymentCardStore(async (records) => {
    const record = records[tabId];
    if (!record) return CARD_SAVE_UNAVAILABLE;
    const { enabled, neverSites } = await readPaymentCardPreferences();
    if (!enabled || !stillCurrent()) return CARD_SAVE_UNAVAILABLE;
    const verdict = paymentCard.landingVerdict(record, source.pageUrl, Date.now());
    if (verdict === "drop" || (verdict === "candidate" && paymentCard.isNeverSite(neverSites, source.hostname))) {
      await removePendingPaymentCard(records, tabId);
      return CARD_SAVE_UNAVAILABLE;
    }
    if (verdict === "wait") return CARD_SAVE_UNAVAILABLE;
    const blocked = await paymentCardPriority(source);
    if (!stillCurrent()) return CARD_SAVE_UNAVAILABLE;
    if (blocked) return waitForCardSave(record);
    paymentCardWaiters.delete(tabId);
    return currentCardSaveSheet(source) ? CARD_SAVE_UNAVAILABLE : record;
  });
  if (!pending.id) return pending;

  const response = await sendNativeMessageWithPairing({
    type: "cardExists", number: pending.number, checkoutUrl: pending.checkoutUrl, url: source.pageUrl,
  }, () => withPaymentCardStore((records) => {
    if (!stillCurrent() || records[tabId]?.id !== pending.id
      || paymentCard.landingVerdict(pending, source.pageUrl, Date.now()) !== "candidate") return CARD_SAVE_UNAVAILABLE;
  }));
  if (response?.type !== "cardStatus" || response.sameSite !== true) return CARD_SAVE_UNAVAILABLE;

  const sheet = await withPaymentCardStore(async (records) => {
    if (records[tabId]?.id !== pending.id) return CARD_SAVE_UNAVAILABLE;
    const { enabled, neverSites } = await readPaymentCardPreferences();
    if (!stillCurrent()) return CARD_SAVE_UNAVAILABLE;
    if (response.exists === true || paymentCard.isNeverSite(neverSites, source.hostname)
      || (typeof response.site === "string" && paymentCard.isNeverSite(neverSites, response.site))
      || paymentCard.landingVerdict(pending, source.pageUrl, Date.now()) === "drop") {
      await removePendingPaymentCard(records, tabId);
      return CARD_SAVE_UNAVAILABLE;
    }
    if (!enabled || response.exists !== false || typeof response.site !== "string" || !response.site
      || typeof response.vaultBinding !== "string" || !response.vaultBinding
      || !(await liveTopDocument(source))) return CARD_SAVE_UNAVAILABLE;
    const blocked = await paymentCardPriority(source);
    if (!stillCurrent() || paymentCard.landingVerdict(pending, source.pageUrl, Date.now()) !== "candidate") {
      return CARD_SAVE_UNAVAILABLE;
    }
    if (blocked) return waitForCardSave(pending);
    if (currentCardSaveSheet(source)) return CARD_SAVE_UNAVAILABLE;
    const next = {
      ...source, cardId: crypto.randomUUID(), pendingId: pending.id, seen: false, receipted: false, site: response.site,
      number: pending.number, holder: normalizedCapturedHolder(pending.holder), expiry: pending.expiry,
      brand: response.brand ?? null, last4: paymentCard.lastFour(pending.number),
      vaultBinding: response.vaultBinding, deadlineMs: Date.now() + paymentCard.SHEET_LIFETIME_MS,
      captureDeadlineMs: pending.capturedAt + paymentCard.PENDING_TTL_MS,
      timer: null, claimed: false,
    };
    paymentCardSheets.set(tabId, next);
    return next;
  });
  return sheet.cardId ? mountPaymentCardSaveSheet(sheet, pending.id) : sheet;
}

async function mountPaymentCardSaveSheet(sheet, pendingId) {
  if (paymentCardSheets.get(sheet.tabId) !== sheet) return CARD_SAVE_UNAVAILABLE;
  const { tabId, cardId, pageUrl, origin, brand, last4, expiry, deadlineMs, captureDeadlineMs } = sheet;
  if (Date.now() >= captureDeadlineMs) {
    retireCardSaveSheet(sheet, undefined, false);
    return CARD_SAVE_UNAVAILABLE;
  }
  const ackBy = Date.now() + PASSKEY_SHEET_ACK_MS;
  let ackTimer;
  let mounted = false;
  const cancellation = new Promise((resolve) => {
    sheet.cancelMount = resolve;
    ackTimer = setTimeout(resolve, PASSKEY_SHEET_ACK_MS);
  });
  try {
    const ack = await Promise.race([cancellation, sendSaveCardMessage(sheet, {
      type: "cardSaveShow", cardId, pageUrl, origin, brand, last4, expiry, deadlineMs, captureDeadlineMs,
    })]);
    if (Date.now() > ackBy || ack?.type !== "cardSaveMounted" || ack.cardId !== cardId
      || paymentCardSheets.get(tabId) !== sheet) return CARD_SAVE_UNAVAILABLE;
    // The capture stays pending until the page reports the card visible (noteCardSaveVisible).
    mounted = await withPaymentCardStore((records) =>
      records[tabId]?.id === pendingId && paymentCardSheets.get(tabId) === sheet);
    if (!mounted) return CARD_SAVE_UNAVAILABLE;
    sheet.mounted = true;
    sheet.timer = setTimeout(() => expireCardSaveSheet(sheet), Math.max(0, deadlineMs - Date.now()));
    return { type: "cardSaveMounted" };
  } finally {
    clearTimeout(ackTimer);
    delete sheet.cancelMount;
    if (!mounted) retireCardSaveSheet(sheet);
  }
}

function boundCardSaveSheet(message, sender) {
  const source = autofillOfferSender(sender);
  const sheet = source && paymentCardSheets.get(source.tabId);
  if (!sheet || typeof message.cardId !== "string" || message.cardId !== sheet.cardId
    || source.windowId !== sheet.windowId || !sameCardSaveRoute(sheet, source)) return null;
  if (Date.now() >= sheet.deadlineMs) {
    expireCardSaveSheet(sheet);
    return null;
  }
  return sheet;
}

// The timer may fire a moment before the wall clock reaches the deadline: it expires explicitly.
function expireCardSaveSheet(sheet) {
  retireCardSaveSheet(sheet, undefined, true, true);
}

// The first sight of the card is its one show: an accepted receipt consumes the pending capture
// whatever happens to the sheet afterwards, so a higher-priority sheet or a concurrent action
// cannot make it show again. The number stays only with the sheet until an action or the sheet's
// lifetime ends. Save and Never wait for the receipt to finish (sheet.receipted).
async function noteCardSaveVisible(message, sender) {
  const sheet = boundCardSaveSheet(message, sender);
  if (!sheet || (sheet.claimed && !sheet.receipt)) return CARD_SAVE_UNAVAILABLE;
  sheet.receipt ??= consumeSeenCard(sheet);
  return sheet.receipt;
}

async function consumeSeenCard(sheet) {
  sheet.seen = true;
  const current = () => paymentCardSheets.get(sheet.tabId) === sheet && !sheet.claimed;
  try {
    return await withPaymentCardStore(async (records) => {
      const record = records[sheet.tabId];
      if (record?.id !== sheet.pendingId) {
        retireCardSaveSheet(sheet);
        return CARD_SAVE_UNAVAILABLE;
      }
      await removePendingPaymentCard(records, sheet.tabId);
      if (!current()) return CARD_SAVE_UNAVAILABLE;
      if (await paymentCardPriority(sheet)) {
        retireCardSaveSheet(sheet);
        return CARD_SAVE_UNAVAILABLE;
      }
      if (!current()) return CARD_SAVE_UNAVAILABLE;
      sheet.receipted = true;
      return { type: "ok" };
    });
  } catch (_) {
    retireCardSaveSheet(sheet);
    return CARD_SAVE_UNAVAILABLE;
  }
}

// Before its first sight a card pushed aside by a higher-priority sheet stays pending and always
// waits for a retry: retryCardSaves defers while the priority holds, and asks the page right away
// when the winning sheet has already closed. A card that never became visible stays pending and
// waits only behind a priority, so it does not remount in a loop. Not now, close and Escape drop it.
function settleUnseenCard(sheet, action) {
  return withPaymentCardStore(async (records) => {
    const record = records[sheet.tabId];
    if (record?.id !== sheet.pendingId) return;
    if (action === "preempted") {
      waitForCardSave(record);
      retryCardSaves(sheet.tabId);
    } else if (action === "unavailable") {
      if (await paymentCardPriority(sheet)) waitForCardSave(record);
    } else {
      await removePendingPaymentCard(records, sheet.tabId);
    }
  });
}

function withPaymentCardNeverList(step) {
  const operation = paymentCardNeverQueue.then(step);
  paymentCardNeverQueue = operation.catch(() => {});
  return operation;
}

function addPaymentCardNeverSite(site) {
  return withPaymentCardNeverList(async () => {
    const { neverSites } = await readPaymentCardPreferences();
    await writeLocalProfile({ [PAYMENT_CARD_NEVER_KEY]: paymentCard.addNeverSite(neverSites, site) });
  });
}

async function saveCardFromSheet(sheet) {
  const { number, holder, expiry, pageUrl: url, vaultBinding } = sheet;
  const response = await sendNativeMessageWithPairing({
    type: "saveCard", number, ...(holder && { holder }), ...(expiry && { expiry }), url, vaultBinding,
  }, (secret) => {
    if (sheet.retired === "locked") return { type: "locked" };
    if (!secret || sheet.retired) return CARD_SAVE_UNAVAILABLE;
  });
  if (response?.type === "cardSaved") return { type: "ok", outcome: "saved" };
  if (response?.type === "cardAlreadySaved") return { type: "ok", outcome: "alreadySaved" };
  if (response?.type === "locked" || response?.type === "cardSaveStale") return { type: "locked" };
  return CARD_SAVE_UNAVAILABLE;
}

async function actOnCardSave(message, sender) {
  const sheet = boundCardSaveSheet(message, sender);
  const { action } = message;
  if (!sheet || sheet.claimed || !CARD_SAVE_ACTIONS.includes(action)
    || ((action === "save" || action === "never") && !sheet.receipted)) return CARD_SAVE_UNAVAILABLE;
  sheet.claimed = action;
  try {
    if (!sheet.seen) {
      // Retire first, so a retry the settlement starts never meets this sheet.
      retireCardSaveSheet(sheet, undefined, false);
      await settleUnseenCard(sheet, action);
      return { type: "ok" };
    }
    if (action === "save") return await saveCardFromSheet(sheet);
    if (action === "never") await addPaymentCardNeverSite(sheet.site);
    return { type: "ok" };
  } catch (_) {
    return CARD_SAVE_UNAVAILABLE;
  } finally {
    retireCardSaveSheet(sheet, undefined, false);
  }
}

function resetPaymentCardStateForTests() {
  for (const sheet of paymentCardSheets.values()) retireCardSaveSheet(sheet, undefined, false);
  paymentCardWaiters.clear();
  paymentCardPending = undefined;
  paymentCardStored = false;
  paymentCardLockState = null;
  paymentCardLockUnapplied = false;
  paymentCardPickerNotice = false;
  paymentCardRevision++;
  paymentCardStoreQueue = Promise.resolve();
  paymentCardNeverQueue = Promise.resolve();
}

function wirePageOfferCleanup() {
  function retireTab(tabId) {
    dropSocialSaveWaiter(socialSaveWaiters.get(tabId));
    retireSocialSaveCard(socialSaveCards.get(tabId));
    revokeAutofillOfferInTab(tabId);
  }
  function retire({ tabId, frameId, url, documentId }) {
    automaticCodes.navigated(tabId, url, frameId);
    if (frameId !== 0) return;
    for (const records of [inlineLoginSteps, recentlyFilledLogins, pendingLoginSubmissions]) {
      const record = records.get(tabId);
      if (record && !mayBeLoginLanding(record.url || record.pageUrl, url)) records.delete(tabId);
    }
    const login = pendingLoginSubmissions.get(tabId);
    if (login) void evaluateSubmittedLogin(login).catch(() => {});
    const loginSheet = loginSaveSheets.get(tabId);
    if (loginSheet && (loginSheet.documentId !== documentId || loginSheet.pageUrl !== url)) retireLoginSaveSheet(loginSheet);
    retireTab(tabId);
    const sheet = paymentCardSheets.get(tabId);
    if (sheet && (sheet.documentId !== documentId || paymentCard.pathKey(url) !== paymentCard.pathKey(sheet.pageUrl))) {
      retireCardSaveSheet(sheet);
    }
  }
  function removeTab(tabId) {
    hostedCards.revoke(tabId);
    paymentCardWaiters.delete(tabId);
    inlineLoginSteps.delete(tabId);
    recentlyFilledLogins.delete(tabId);
    pendingLoginSubmissions.delete(tabId);
    retireLoginSaveSheet(loginSaveSheets.get(tabId));
    automaticCodes.revokeTab(tabId);
    retireTab(tabId);
    retireCardSaveSheet(paymentCardSheets.get(tabId));
    if (chrome.storage?.session) void withPaymentCardStore((records) => {
      if (records[tabId]) return removePendingPaymentCard(records, tabId);
    }).catch(() => {});
  }
  chrome.webNavigation?.onBeforeNavigate?.addListener(({ tabId, frameId }) => hostedCards.revoke(tabId, frameId));
  chrome.webNavigation?.onCommitted?.addListener(({ tabId, frameId }) => hostedCards.revoke(tabId, frameId));
  chrome.tabs?.onActivated?.addListener(hostedCards.activated);
  chrome.webNavigation?.onCommitted?.addListener(retire);
  chrome.webNavigation?.onHistoryStateUpdated?.addListener(retire);
  chrome.webNavigation?.onReferenceFragmentUpdated?.addListener(retire);
  chrome.tabs?.onRemoved?.addListener(removeTab);
  chrome.tabs?.onReplaced?.addListener((_added, removed) => removeTab(removed));
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== "local") return;
    const pairing = changes[PAIRING_STORAGE_KEY];
    const pairingChanged = pairing && pairing.oldValue !== pairing.newValue;
    if (pairingChanged) {
      revokeLoginUpdates();
      revokeSocialSaveCards();
    }
    if (changes[autofillSettings.AUTOFILL_SETTINGS_KEY]?.newValue?.offerSaveLogin === false) {
      for (const sheet of loginSaveSheets.values()) retireLoginSaveSheet(sheet);
    }
    if (pairingChanged || changes[autofillSettings.AUTOFILL_SETTINGS_KEY]?.newValue?.fillOneTimeCodes === false) {
      automaticCodes.clear();
    }
    if (pairingChanged || changes[autofillSettings.AUTOFILL_SETTINGS_KEY]?.newValue?.showCards === false) {
      void clearPaymentCards()?.catch(() => {});
    }
  });
}

const inlineUnlockTargets = new Map();

async function requestInlineUnlock(sender) {
  if (!isContentScriptSender(sender) || !socialSignIn.isHttpsUrl(sender.url) || !sender.documentId) return;
  const source = { tabId: sender.tab.id, windowId: sender.tab.windowId, frameId: sender.frameId,
    documentId: sender.documentId, pageUrl: sender.url };
  if (!(await verifyPromptDocument(source)) || !(await isPromptTabVisible(source))) return;
  const top = await chrome.webNavigation?.getFrame?.({ tabId: source.tabId, frameId: 0 }).catch(() => null);
  const target = top?.documentId && socialSignIn.isHttpsUrl(top.url)
    ? { ...source, frameId: 0, documentId: top.documentId, pageUrl: top.url } : null;
  if (target) setRecentLoginRecord(inlineUnlockTargets, source.tabId, target, 10_000);
  if (!(await tryOpenActionPopup(source.windowId))) {
    if (inlineUnlockTargets.get(source.tabId) === target) inlineUnlockTargets.delete(source.tabId);
    await sendNativeMessageWithPairing({ type: "requestUnlock" });
  }
}

async function resolveInlineUnlockTab(tabId, sender) {
  if (!isToolbarPopup(sender) || sender.tab || !Number.isInteger(tabId)) return { type: "unavailable" };
  const target = inlineUnlockTargets.get(tabId);
  if (!target) return { type: "unavailable" };
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active || tab.windowId !== target.windowId || !(await liveTopDocument(target))
    || inlineUnlockTargets.get(tabId) !== target) return { type: "unavailable" };
  inlineUnlockTargets.delete(tabId);
  return { type: "inlineUnlockTab", url: target.pageUrl };
}

function handleRuntimeMessage(message, sender, sendResponse) {
  if (message?.type === "claimAutomaticCode") {
    claimAutomaticCode(sender).then(sendResponse, () => sendResponse(AUTOMATIC_CODE_NONE));
    return true;
  }
  if (["cardCapture", "cardSaveRequest", "cardSaveVisible", "cardSaveAction"].includes(message?.type)) {
    const capture = message.type === "cardCapture";
    const operation = capture ? capturePaymentCard(message, sender)
      : message.type === "cardSaveRequest" ? requestCardSave(message, sender)
        : message.type === "cardSaveVisible" ? noteCardSaveVisible(message, sender)
          : actOnCardSave(message, sender);
    operation.then(sendResponse, () => sendResponse(capture ? CARD_CAPTURE_REFUSED : CARD_SAVE_UNAVAILABLE));
    return true;
  }
  if (message?.type === "socialSaveCardRequest" || message?.type === "socialSaveCardVisible"
    || message?.type === "socialSaveCardAction") {
    const operation = message.type === "socialSaveCardRequest" ? requestSocialSaveCard(message, sender)
      : message.type === "socialSaveCardVisible" ? noteSocialSaveCardVisible(message, sender)
        : actOnSocialSaveCard(message, sender);
    operation.then(sendResponse, () => sendResponse(SOCIAL_SAVE_CARD_UNAVAILABLE));
    return true;
  }
  if (message?.type === "autofillOfferRequest" || message?.type === "autofillOfferAction") {
    const operation = message.type === "autofillOfferRequest"
      ? requestAutofillOffer(sender) : actOnAutofillOffer(message, sender);
    operation.then(sendResponse, () => sendResponse(OFFER_UNAVAILABLE));
    return true;
  }
  if (message && (Object.hasOwn(message, "autofillOfferId")
    || (message.type === "fillCredential" && typeof message.id === "string" && message.id.startsWith("offer-v1:")))) {
    sendResponse(OFFER_UNAVAILABLE);
    return false;
  }
  if (message && (message.type === "getIdentitySuggestions" || message.type === "fillIdentity")) {
    if (!isIdentitySender(message, sender)) {
      sendResponse(addressError("address_unauthorized"));
      return true;
    }
    const operation = message.type === "getIdentitySuggestions" ? identitySuggestions() : identityFill(message, sender);
    operation.then(sendResponse).catch(() => sendResponse(addressError("address_unavailable")));
    return true;
  }
  if (message && (message.type === "getCardSuggestions" || message.type === "fillCard")) {
    if (!isIdentitySender(message, sender)) {
      sendResponse(cardError("card_unauthorized"));
      return true;
    }
    const operation = message.type === "getCardSuggestions" ? cardSuggestions(sender) : cardFill(message, sender);
    operation.then(sendResponse).catch(() => sendResponse(cardError("card_unavailable")));
    return true;
  }
  if (message && message.type === 'addressFormReport') {
    sendResponse(acceptAddressReport(message, sender));
    return true;
  }
  if (message && ['prepareAddressFill', 'fillAddress', 'fillPerson', 'getIdentityList'].includes(message.type)) {
    if (!isAddressPopup(sender)) {
      sendResponse(addressError('address_unauthorized'));
      return true;
    }
    const operation = message.type === 'prepareAddressFill' ? prepareAddressFill(message)
      : message.type === 'fillPerson' ? fillSelectedPerson(message)
        : message.type === 'getIdentityList' ? identityList(true) : fillSelectedAddress(message);
    operation.then(sendResponse).catch(() => sendResponse(addressError('address_unavailable')));
    return true;
  }

  if (message?.type === "setPasskeyProxyEnabled" && sender?.tab && !isOptionsPage(sender)) return false;
  if (message && message.type === "openBrowserSettings") {
    if (!isMyPassPage(sender)) return false;
    sendNativeMessageWithPairing({ type: "openBrowserSettings" }).then(sendResponse);
    return true;
  }
  // Popup gesture only. A content script and the browser-check page cannot lock the vault.
  if (message && message.type === "lockVault") {
    if (!isAddressPopup(sender)) return false;
    sendNativeMessageWithPairing({ type: "lockVault" }).then((response) => {
      const cleared = response && (response.type === "ok" || response.type === "locked")
        ? writeSecurityWatches([])
        : Promise.resolve();
      cleared.then(() => sendResponse(response));
    });
    return true;
  }
  // Popup or options page gesture only. A website must not be able to pull the vault window forward.
  // The popup's "+" menu may also ask the main window to start a new address or files item (kinds
  // the bridge cannot create itself); only those two values travel, anything else is refused here.
  if (message && message.type === "openApp") {
    if (!isAddressPopup(sender) && !isOptionsPage(sender)) return false;
    const request = { type: "openApp" };
    if (message.newEntry !== undefined) {
      if (!isAddressPopup(sender) || !OPEN_APP_NEW_ENTRY_KINDS.includes(message.newEntry)) {
        sendResponse({ type: "error", message: "invalid_request" });
        return true;
      }
      request.newEntry = message.newEntry;
    }
    sendNativeMessageWithPairing(request).then(sendResponse);
    return true;
  }
  if (message?.type === "resolveInlineUnlockTab") {
    resolveInlineUnlockTab(message.tabId, sender).then(sendResponse, () => sendResponse({ type: "unavailable" }));
    return true;
  }
  if (message?.type === "requestInlineUnlock") {
    requestInlineUnlock(sender).then(() => sendResponse({ type: "ok" }), () => sendResponse({ type: "error" }));
    return true;
  }
  if (message?.type === "launchApp") {
    if (sender?.tab || !isAddressPopup(sender)) return false;
    sendNativeMessage({ type: "launchApp" }).then(sendResponse);
    return true;
  }
  if (POPUP_UNLOCK_TYPES.includes(message?.type) && (sender?.tab || !isAddressPopup(sender))) return false;
  // The pasted or copied text stays inside the extension. The reply is only
  // whether to warn. sender.url is the page, so the message cannot name a
  // different host. Not added to knownTypes: the native app must not receive it.
  if (message && message.type === "checkSecurityUse") {
    if (!sender || !sender.tab || !sender.url) return false;
    if (!urlMatch.hostnameMatches(message.url, sender.url)) {
      sendResponse({ warn: false });
      return true;
    }
    const action = message.action === "paste" || message.action === "copy" ? message.action : "";
    const text = typeof message.text === "string" ? message.text : "";
    Promise.all([readSecuritySettings(), readSecurityWatches()]).then(([settings, watches]) => {
      const result = securityWatch.evaluateSecurityUse(settings, watches, action, text, sender.url, Date.now());
      return writeSecurityWatches(result.watches).then(() => sendResponse({ warn: result.warn === true }));
    });
    return true;
  }
  // The toolbar popup can look up and act on a site observation. Only the page's top
  // frame can report a click or frame signal. Confirm writes are constructed by the worker.
  if (message && ["getSocialSignIn", "recordSocialSignIn", "actOnSocialSignIn", "clearSocialSignInNeverAsk"].includes(message.type)) {
    const fromPopup = !sender?.tab && isToolbarPopup(sender);
    if (message.type === "recordSocialSignIn"
      && (fromPopup || message.source === "confirm" || message.source === "cardConfirm")) return false;
    if (message.type === "clearSocialSignInNeverAsk" && !fromPopup) return false;
    if (!fromPopup && !isContentScriptSender(sender)) return false;
    handleSocialSignInMessage(message, sender, fromPopup).then(sendResponse, () => sendResponse({ type: "error" }));
    return true;
  }
  if (message && message.type === "getBrowserManagerDiagnostics") {
    if (sender && sender.tab && !isMyPassPage(sender)) return false;
    getBrowserManagerDiagnostics().then(async (result) => {
      const status = await attachPasskeyProxyIfEligible();
      const reported = await reportBrowserDiagnostics(status, result);
      sendResponse({ ...result, reported });
    });
    return true;
  }
  if (message && message.type === "getPasskeyProxyStatus") {
    attachPasskeyProxyIfEligible().then(sendResponse);
    return true;
  }
  if (message?.type === "loginSaveSheetRequest" || message?.type === "loginSaveSheetAction") {
    const result = message.type === "loginSaveSheetRequest"
      ? requestLoginSaveSheet(sender) : actOnLoginSaveSheet(message, sender);
    result.then(sendResponse, () => sendResponse(LOGIN_SAVE_SHEET_UNAVAILABLE));
    return true;
  }
  if (message?.type === "loginSelectionEdited") {
    // The page no longer holds the account the user picked. A report only ever forgets it.
    if (isContentScriptSender(sender) && sender.frameId === 0 && sender.documentId
      && Number.isInteger(message.inlineRequestId)) {
      for (const map of [inlineLoginSteps, recentlyFilledLogins]) {
        const record = map.get(sender.tab.id);
        if (record?.documentId === sender.documentId && record.inlineRequestId === message.inlineRequestId) {
          map.delete(sender.tab.id);
        }
      }
    }
    sendResponse({ type: "ok" });
    return false;
  }
  if (message?.type === "loginLandingReady") {
    reportLoginLanding(sender);
    sendResponse({ type: "ok" });
    return false;
  }
  // Prompts (save login / save 2FA / settings). Ahead of the knownTypes gate: these are UI
  // messages for the background itself, never forwarded to the app as-is.
  if (message && (message.type === "requestPrompt" || message.type === "openMyPassSettings")) {
    const kind = message.type === "openMyPassSettings" ? "settings" : message.kind;
    const done = kind === "saveLogin" && message.evaluateLogin === true
      ? () => sendResponse({ type: "ok" }) : sendResponse;
    createPrompt(kind, message, sender).then(done, () => done({ type: "error", code: "prompt_failed" }));
    return true;
  }
  if (message && message.type === "getPrompt") {
    getPromptForUi(message, sender).then(sendResponse).catch(() => sendResponse({ type: "error", code: "prompt_failed" }));
    return true;
  }
  if (message && message.type === "consumePrompt") {
    consumePrompt(message, sender).then(sendResponse).catch(() => sendResponse({ type: "error", code: "prompt_failed" }));
    return true;
  }
  // A save proposal is raised only by a prompt the user confirmed (consumePrompt) or by the popup's
  // own Add 2FA section. A content script no longer has any reason to send one.
  if (message && (message.type === "proposeSaveLogin" || message.type === "proposeSaveTotp")
    && sender && sender.tab && !isMyPassPage(sender)) {
    sendResponse({ type: "error", code: "prompt_unauthorized" });
    return true;
  }

  if (message?.type === "claimPasskeyPopup") {
    if (sender?.tab || !isAddressPopup(sender)) return false;
    withPasskeyState(async () => {
      const pending = await readPending();
      if (!passkeyAwaitingApproval(pending) || pending.terminal || !pending.sheet
        || pending.requestId !== message.requestId || cancelledPasskeys.has(pending.requestId)) return false;
      const { sheet, ...popupPending } = pending;
      if (!await writePending(popupPending)) return false;
      dismissPasskeySheet(pending);
      releaseSocialSavePasskeyTarget(pending.requestId);
      return true;
    }).then(sendResponse, () => sendResponse(false));
    return true;
  }

  if (message?.type === "passkeySheetUnavailable") {
    withPasskeyState(async () => {
      const pending = await readPending();
      if (!passkeyAwaitingApproval(pending) || pending.terminal || pending.requestId !== message.requestId
        || cancelledPasskeys.has(pending.requestId) || !isSheetSender(pending, message, sender)) return false;
      await fallbackFromPasskeySheet(pending);
      return true;
    }).then(sendResponse, () => sendResponse(false));
    return true;
  }

  if (["passkeyCreateConfirm", "passkeyGetApprove", "passkeyCancelUI"].includes(message?.type)) {
    if (!Object.hasOwn(message, "sheetId") && (sender?.tab || !isAddressPopup(sender))) return false;
    handlePasskeyAction(message, sender).then(sendResponse, () => sendResponse({
      error: passkeyNotAllowedError("MyPass could not complete the passkey request. Try again on the website.")
    }));
    return true;
  }

  // The popup requests an immediate status check even when the worker is awake.
  // The periodic alarm also wakes the worker to refresh while the popup is closed.
  if (message && message.type === "refreshPasskeyProxy") {
    attachPasskeyProxyIfEligible();
    return false;
  }

  // Extension-page only. A content script must not be able to read generator history.
  // The list itself is in the vault.
  if (message && message.type === "getGeneratedPasswordHistory") {
    if (sender && sender.tab) {
      sendResponse({ type: "generatedPasswordHistory", entries: [] });
      return true;
    }
    migrateLocalPasswordHistory()
      .then(() => sendNativeMessageWithPairing({ type: "getGeneratedPasswordHistory" }))
      .then((response) => {
        sendResponse(response && response.type ? response : { type: "error", message: i18n.t("myPassUnavailable") });
      })
      .catch(() => sendResponse({ type: "error", message: i18n.t("myPassUnavailable") }));
    return true;
  }

  // Random, memorable, and PIN passwords are made in the extension page. Only
  // that page may write them into history. A content script already gets its
  // password from generatePassword, which records on its own.
  if (message && message.type === "recordGeneratedPassword") {
    if ((sender && sender.tab) || !message.password) {
      sendResponse({ type: "error" });
      return true;
    }
    migrateLocalPasswordHistory()
      .then(() => recordVaultPasswordHistory(message.password, message.url || "", message.createdAt || Date.now()))
      .then((response) => {
        sendResponse(response && response.type === "ok" ? { type: "ok" } : (response || { type: "error" }));
      });
    return true;
  }

  if (message && message.type === "deleteGeneratedPassword") {
    if ((sender && sender.tab) || !message.id) {
      sendResponse({ type: "error" });
      return true;
    }
    sendNativeMessageWithPairing({ type: "deleteGeneratedPassword", id: message.id })
      .then((response) => {
        sendResponse(response && response.type === "ok" ? { type: "ok" } : (response || { type: "error" }));
      })
      .catch(() => sendResponse({ type: "error" }));
    return true;
  }

  // The generator window already shows the password. Autofill types that same
  // value into the active site. It does not ask the app for a new one.
  if (message && message.type === "fillGeneratedPassword") {
    if ((sender && sender.tab) || !message.password) {
      sendResponse({ type: "error" });
      return true;
    }
    relayFillToActiveTab({ type: "generatedPassword", password: message.password }, message.url, sender);
    sendResponse({ type: "generatedPasswordFilled" });
    return true;
  }

  // The popup opened a tab for a vault row. The new tab's content script claims
  // this record once it loads, because activeTab does not cover a tab the popup
  // just created, so the popup cannot push the fill itself.
  if (message && message.type === "armOpenAndFill") {
    if (sender && sender.tab) {
      sendResponse({ type: "error" });
      return true;
    }
    if (typeof message.tabId !== "number" || !message.id || !message.url) {
      sendResponse({ type: "error" });
      return true;
    }
    chrome.storage.session.set({
      [PENDING_OPEN_FILL_KEY]: {
        tabId: message.tabId,
        id: message.id,
        url: message.url,
        at: Date.now()
      }
    }, () => sendResponse({ type: "ok" }));
    return true;
  }

  if (message && message.type === "claimPendingFill") {
    if (!sender || !sender.tab || sender.frameId !== 0) {
      sendResponse({ type: "none" });
      return true;
    }
    chrome.storage.session.get([PENDING_OPEN_FILL_KEY], (stored) => {
      const pending = stored && stored[PENDING_OPEN_FILL_KEY];
      if (!pending || pending.tabId !== sender.tab.id || Date.now() - pending.at > PENDING_OPEN_FILL_TTL_MS) {
        sendResponse({ type: "none" });
        return;
      }
      if (!urlMatch.fillTargetMatches(pending.url, message.url)) {
        sendResponse({ type: "none" });
        return;
      }
      chrome.storage.session.remove([PENDING_OPEN_FILL_KEY], () => {
        sendNativeMessageWithPairing({ type: "fillCredential", id: pending.id, url: pending.url }).then((response) => {
          const noted = response && response.type === "credential"
            ? noteFilledCredential(response, pending.url)
            : Promise.resolve();
          noted.then(() => {
            if (response && response.type === "credential") {
              sendApplyFill(sender.tab.id, response, pending.url);
            }
            sendResponse({ type: "ok" });
          });
        });
      });
    });
    return true;
  }

  if (!message || !knownTypes.includes(message.type)) {
    return false;
  }
  const isVaultBrowse = ["listEntries", "searchEntries", "getFavorites"].includes(message.type);
  // These popup-only vault views can include address summaries independent of the site.
  if (isVaultBrowse && !isAddressPopup(sender)) {
    return false;
  }

  if (message.type === "setPasskeyProxyEnabled") {
    setPasskeyProxyEnabled(message).then(sendResponse);
    return true;
  }

  if (message.type === "startPairing") {
    startBrowserPairing().then(sendResponse, () => sendResponse({ type: "error" }));
    return true;
  }

  if (message.type === "completePairing") {
    sendPairingCompletion(message).then((response) => {
      attachPasskeyProxyIfEligible();
      sendResponse(response);
    });
    return true;
  }

  // Keep routing and inline correlation inside the extension and derive the browse audience here.
  const { inlineRequestId, codeOnly, forPopup, passwordStep, rememberLoginStep, inlinePreference, popupTabId, popupDocumentId, ...nativeMessage } = message;
  const isSiteLookup = message.type === "getCredentials";
  if ((isSiteLookup || isVaultBrowse) && !sender?.tab && isToolbarPopup(sender)) {
    nativeMessage.forPopup = true;
  }
  if (isSiteLookup && isContentScriptSender(sender)) {
    const wantsHttps = socialSignIn.isHttpsUrl(message.url);
    if (typeof sender.url !== "string" || (wantsHttps && !urlMatch.hostnameMatches(message.url, sender.url))) {
      sendResponse({ type: "error", message: "invalid_request" });
      return false;
    }
    if (!wantsHttps && socialSignIn.isHttpsUrl(sender.url)) {
      // The sender URL must not turn a non-HTTPS request into a credential match.
      sendResponse({ type: "credentialList", credentials: [] });
      return false;
    }
    nativeMessage.url = sender.url;
    const step = passwordStep === true && sender.frameId === 0 && inlineLoginSteps.get(sender.tab.id);
    if (step?.filled && Date.now() - step.at < INLINE_LOGIN_STEP_MS) {
      nativeMessage.inlinePreference = { id: step.id, url: step.url };
    }
  }
  const remember = message.type === "fillCredential" && Number.isInteger(inlineRequestId) && rememberLoginStep === true
    && isContentScriptSender(sender) && sender.frameId === 0 && sender.documentId
    && socialSignIn.isHttpsUrl(sender.url) && urlMatch.fillTargetMatches(message.url, sender.url);
  const step = remember && { id: message.id, url: sender.url, at: Date.now(), filled: false,
    documentId: sender.documentId, inlineRequestId };
  if (step) setRecentLoginRecord(inlineLoginSteps, sender.tab.id, step, INLINE_LOGIN_STEP_MS);
  if (message.type === "generatePassword") {
    const preview = message.preview === true && !(sender && sender.tab);
    readGeneratorSettings().then((settings) => {
      // "Use by default for suggestions" replaces the app generator for the
      // in-page Generate button and the popup's one-click Generate. Smart, and
      // a generator window asking to preview a smart password, still go to the app.
      if (!preview && settings.useAsDefault && settings.type !== "smart") {
        const password = passwordGenerator.generateFromSettings(settings);
        deliverGeneratedOrFilled(
          message, sender, sendResponse, { type: "generatedPassword", password: password }, false
        );
        return;
      }
      sendNativeMessageWithPairing(nativeMessage).then((response) => {
        deliverGeneratedOrFilled(message, sender, sendResponse, response, preview);
      });
    });
    return true;
  }

  (async () => {
    const popupFill = message.type === "fillCredential" && !sender?.tab && isToolbarPopup(sender);
    // The toolbar may temporarily have no current window in the worker while it owns focus.
    const popupTarget = popupFill ? await popupCodeTarget(message.url, popupTabId, popupDocumentId) : null;
    if (popupFill && !popupTarget) {
      sendResponse({ type: "error", message: "invalid_request" });
      return;
    }
    // The bridge matches the entry against the page's current URL.
    if (popupTarget) nativeMessage.url = popupTarget.url;
    const response = await sendNativeMessageWithPairing(nativeMessage);
    deliverGeneratedOrFilled(message, sender, sendResponse, response, false, step, popupTarget);
  })().catch(() => sendResponse({ type: "error", message: "invalid_request" }));

  return true; // keep the message channel open for the async sendNativeMessage response
}

chrome.runtime.onConnect?.addListener(connectHostedCardPopup);
chrome.runtime.onMessage.addListener(handleRuntimeMessage);
wirePageOfferCleanup();
if (chrome.storage?.session) void sweepPaymentCards().catch(() => {});
if (chrome.storage?.local) void withAutofillOfferProfile(loadAutofillOfferPreference).catch(() => {});

// MV3 requires proxy listeners to be registered synchronously in the first turn of the
// event loop — never inside a callback — or Chrome will not deliver events to a worker
// it had to wake up.
if (typeof chrome !== "undefined" && chrome.webAuthenticationProxy) {
  function handleProxyRequest(kind, { requestId, requestDetailsJson }) {
    // Start resolving the active document as the proxy event arrives, in parallel
    // with phase one. Only a validated native pending response can use the source.
    const origin = originFromRequestDetails(requestDetailsJson);
    const source = origin ? resolvePasskeySource(origin) : null;
    return handlePasskeyRequest(kind, requestId, requestDetailsJson, source);
  }

  chrome.webAuthenticationProxy.onCreateRequest.addListener((requestInfo) => handleProxyRequest("create", requestInfo));
  chrome.webAuthenticationProxy.onGetRequest.addListener((requestInfo) => handleProxyRequest("get", requestInfo));

  chrome.webAuthenticationProxy.onIsUvpaaRequest.addListener((requestInfo) => {
    answerIsUvpaa(requestInfo.requestId);
  });

  chrome.webAuthenticationProxy.onRequestCanceled.addListener((requestId) => {
    if (dispatchingPasskeys.has(requestId)) cancelledPasskeys.add(requestId);
    withPasskeyState(async () => {
      const pending = await readPending();
      if (pending?.requestId !== requestId) return null;
      const cancellation = passkeyCancellation(pending);
      await clearPasskeyReservation(requestId);
      return cancellation;
    }).then((claim) => claim && finishPasskeyCancellation(claim)).catch(() => {});
  });

  function retirePasskeyDocument(tabId, documentId) {
    withPasskeyState(async () => {
      const pending = await readPending();
      if (passkeyAwaitingApproval(pending) && pending.sheet?.tabId === tabId
        && pending.sheet.documentId !== documentId) await fallbackFromPasskeySheet(pending);
    }).catch(() => {});
  }
  chrome.webNavigation?.onCommitted?.addListener(({ tabId, frameId, documentId }) => {
    if (frameId === 0) retirePasskeyDocument(tabId, documentId);
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => retirePasskeyDocument(tabId));
  chrome.tabs?.onReplaced?.addListener((_addedTabId, removedTabId) => retirePasskeyDocument(removedTabId));
  void recoverPasskeySheet().catch(() => {});

  if (chrome.notifications && chrome.notifications.onClicked) {
    chrome.notifications.onClicked.addListener((id) => {
      if (id === "mypass-passkey") {
        withPasskeyState(async () => {
          const pending = await readPending();
          if (passkeyAwaitingApproval(pending) && !pending.sheet) void openPasskeyPopup(pending.requestId);
        }).catch(() => {});
      }
      // Opening the popup is enough. A failed open must not post the notification again,
      // and this click must not ask the app to come forward.
      else if (id === "mypass-unlocked" && chrome.action && typeof chrome.action.openPopup === "function") {
        chrome.action.openPopup().catch(() => {});
      }
    });
  }
}

if (chrome.alarms?.get || chrome.webAuthenticationProxy) {
  const refreshVaultStatus = () => {
    const refresh = chrome.webAuthenticationProxy
      ? attachPasskeyProxyIfEligible()
      : sendNativeMessageWithPairing({ type: "getPasskeyProxyStatus" });
    return refresh.catch(() => {});
  };

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === PASSKEY_REFRESH_ALARM) {
      refreshVaultStatus();
      return;
    }
    if (alarm.name !== PASSKEY_WATCHDOG_ALARM || !chrome.webAuthenticationProxy) return;
    withPasskeyState(async () => {
      const pending = await readPending();
      if (!pending || cancelledPasskeys.has(pending.requestId)) return null;
      const settlement = settlingPasskeys.get(pending.requestId);
      if (settlement && settlement.watchdogDeferrals < PASSKEY_WATCHDOG_MAX_DEFERRALS) {
        settlement.watchdogDeferrals += 1;
        chrome.alarms.create(PASSKEY_WATCHDOG_ALARM, { delayInMinutes: 0.5 });
        return null;
      }
      if (settlement || pending.cancellationClaimed) {
        // Release the slot when Chrome hangs or the timeout completion has already
        // been attempted. A late response no longer owns the reservation.
        const claim = passkeyCancellation(pending);
        await clearPasskeyReservation(pending.requestId);
        return { claim };
      }
      const claim = await reservePasskeyCancellation(pending);
      chrome.alarms.create(PASSKEY_WATCHDOG_ALARM, { delayInMinutes: 0.5 });
      return { claim, reason: "Timed out waiting for confirmation" };
    }).then((result) => result && finishPasskeyCancellation(result.claim, result.reason))
      .catch(() => {});
  });

  // Alarms survive worker suspension but may be cleared by a browser restart.
  // Recreate only when absent so frequent worker starts do not postpone the retry.
  if (chrome.alarms.get) chrome.alarms.get(PASSKEY_REFRESH_ALARM).then((alarm) => {
    if (!alarm) chrome.alarms.create(PASSKEY_REFRESH_ALARM, { periodInMinutes: 0.5 });
  });
  chrome.runtime.onStartup?.addListener(refreshVaultStatus);
  chrome.runtime.onInstalled?.addListener(refreshVaultStatus);
  void applyActionIcon("locked");
  refreshVaultStatus();
}

if (typeof chrome !== "undefined" && chrome.runtime) {
  const diagnosticEvents = [];
  if (chrome.permissions) diagnosticEvents.push(chrome.permissions.onAdded, chrome.permissions.onRemoved);
  if (chrome.management) diagnosticEvents.push(chrome.management.onEnabled, chrome.management.onDisabled,
    chrome.management.onInstalled, chrome.management.onUninstalled);
  if (chrome.privacy && chrome.privacy.services && chrome.privacy.services.passwordSavingEnabled) {
    diagnosticEvents.push(chrome.privacy.services.passwordSavingEnabled.onChange);
  }
  diagnosticEvents.forEach((event) => {
    if (event) event.addListener(() => { attachPasskeyProxyIfEligible().catch(() => {}); });
  });
}

// A keyboard command is a user gesture in this extension, not a page message.
// The page-facing lockVault handler stays limited to popup.html.
function lockVaultFromCommand() {
  sendNativeMessageWithPairing({ type: "lockVault" }).then((response) => {
    if (!(response && (response.type === "ok" || response.type === "locked"))) return;
    writeSecurityWatches([]).then(() => {
      if (chrome.storage && chrome.storage.session) {
        chrome.storage.session.set({ vaultLockedNotice: Date.now() });
      }
    });
  }).catch(() => {});
}

if (typeof chrome !== "undefined" && chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === "lock-vault") lockVaultFromCommand();
  });
}

if (typeof module !== "undefined") {
  module.exports = {
    ACTION_ICON_PATHS,
    iconStateForResponse,
    applyActionIcon,
    resetActionIconStateForTests,
    passkeyPresenceDeadlineFits,
    PAIRING_STORAGE_KEY,
    PASSKEY_WATCHDOG_ALARM,
    PASSKEY_REFRESH_ALARM,
    getBrowserManagerDiagnostics,
    reportBrowserDiagnostics,
    PENDING_KEY,
    knownTypes,
    attachPasskeyProxyIfEligible,
    syncPasskeyProxyFromStatus,
    handlePasskeyRequest,
    completePasskeyRequest,
    passkeyNotAllowedError,
    originFromRequestDetails,
    answerIsUvpaa,
    readPending,
    writePending,
    clearPending,
    attachPairingField,
    persistPairingResponse,
    clearStaleSecretOnPairingRequired,
    detectBrowserName,
    sendPairingCompletion,
    handleRuntimeMessage,
    noteFilledCredential,
    flushSocialSignInQueue,
    resetSocialSignInStateForTests,
    resetPaymentCardStateForTests,
    sweepPaymentCards,
    automaticCodes,
    PAYMENT_CARD_PENDING_KEY,
    PAYMENT_CARD_NEVER_KEY,
    SOCIAL_SIGN_IN_PENDING_KEY,
    SOCIAL_SIGN_IN_ENABLED_KEY,
    hostnameMatches: urlMatch.hostnameMatches,
    fillTargetMatches: urlMatch.fillTargetMatches,
    resolveSenderFillTarget,
    relayFillToActiveTab,
    openMyPassPrompt,
    openPasskeyPopup,
    createPrompt,
    getPromptForUi,
    consumePrompt,
    readPrompts,
    writePrompts,
    sweepExpiredPrompts,
    PROMPT_EXPIRY_ALARM,
    PROMPT_WINDOW_KEY,
    PROMPT_BADGE_TEXT,
    PROMPT_AUTO_OPEN_MS
  };
}
