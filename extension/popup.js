// Every user-visible string comes from shared/i18n.js (the `_locales` catalogs). Same global-scope
// rule as the shared bags below: loaded as a classic script in popup.html, so no destructuring.
const i18n = typeof require === 'function'
  ? require('./shared/i18n.js')
  : window.mypassI18n;
const popupUrlMatch = typeof require === 'function'
  ? require('./shared/url-match.js')
  : mypassUrlMatch;
const popupSocialSignIn = typeof require === 'function'
  ? require('./shared/social-sign-in.js')
  : mypassSocialSignIn;

const PAIRING_STARTED_AT_KEY = 'pairingStartedAt';
const PAIRING_CHALLENGE_TTL_MS = 120_000;

const LOCKED_TITLE_TEXT = i18n.t('myPassLocked');
const LAUNCH_POLL_INTERVAL_MS = 500;
const LAUNCH_POLL_MAX_ATTEMPTS = 30;

function lockedPanelModel(mode, options = {}) {
  const showForm = mode === 'locked';
  const showDevice = showForm && options.deviceUnlock === true;
  const model = {
    title: LOCKED_TITLE_TEXT, showForm, showDevice,
    // Touch ID first: the Touch ID view and one automatic prompt instead of the password form.
    touchFirst: showDevice && options.touchId === true,
    deviceLabelKey: showDevice ? (options.touchId ? 'unlockWithTouchId' : 'unlockWithSystemPassword') : null,
    helperKey: null, launchAction: null,
  };
  switch (mode) {
    case 'starting':
      return { ...model, title: i18n.t('startingMyPass') };
    case 'notRunning':
      return {
        ...model, title: i18n.t('appNotRunningTitle'), launchAction: 'launch',
        helperKey: options.launchFailed ? 'launchFailed' : null,
      };
    case 'hostMissing':
      return { ...model, title: i18n.t('hostMissingTitle'), helperKey: 'hostUnavailableStatus' };
    case 'inApp':
      return { ...model, helperKey: 'unlockInApp', launchAction: 'openApp' };
    default:
      return model;
  }
}

/** Unrecognized Touch ID prompts in one lock spell before the popup switches to the password. */
const DEVICE_FAILURE_LIMIT = 3;

function classifyLaunchResponse(response) {
  if (response?.type === 'launchStarted' || response?.type === 'launchNotNeeded') return 'started';
  return response?.message === 'launch_unavailable' ? 'unavailable' : 'failed';
}

function isHostMissing(response) {
  return response?.type === 'error' && response.code === 'native_host_not_found';
}

function isAppConnectionError(response) {
  return !response || (response.type === 'error'
    && (response.message === 'app_not_running' || response.code === 'connection_unavailable'));
}

function sendPopupMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      void chrome.runtime.lastError;
      resolve(response);
    });
  }).catch(() => null);
}

const EMPTY_LIST_TITLE_TEXT = i18n.t('emptyListTitle');
const FAVORITES_HEADER_TEXT = i18n.t('categoryFavorites');
const NO_FAVORITES_TEXT = i18n.t('noFavorites');
const NO_ITEMS_TEXT = i18n.t('noItems');
const NO_SEARCH_RESULTS_TEXT = i18n.t('noMatches');
const BROWSER_CATEGORIES = [
  { id: 'thisSite', title: i18n.t('categoryThisSite') },
  { id: 'favorites', title: i18n.t('categoryFavorites') },
  { id: 'all', title: i18n.t('categoryAll') },
  { id: 'logins', title: i18n.t('categoryLogins') },
  { id: 'passkeys', title: i18n.t('categoryPasskeys') },
  { id: 'codes', title: i18n.t('categoryCodes') },
  { id: 'cards', title: i18n.t('categoryCards') },
  { id: 'addresses', title: i18n.t('categoryAddresses') },
  { id: 'notes', title: i18n.t('categoryNotes') }
];

function passkeyProxyStatusText(status, context, matchedCredentials) {
  if (status && status.proxyState === 'disabled'
    && (!context || context.kind !== 'site' || !passkeySiteHints.hasSiteHint(context.url, matchedCredentials))) return '';
  const messages = {
    active: '',
    disabled: i18n.t('passkeysOff'),
    locked: '', // The locked panel already explains how to unlock.
    unpaired: '', // Pairing has its own panel.
    unavailable: '', // Connection errors have their own panel.
    'attachment-error': i18n.t('passkeysBlocked')
  };
  return messages[status && status.proxyState] || '';
}

function browserManagerDiagnosticsText(result) {
  if (!result) return '';
  const names = (result.extensions || []).map((item) => item.name);
  if (result.passwordSavingEnabled === true) names.unshift(i18n.t('browserPasswordSaving'));
  return names.length ? i18n.t('alsoEnabled', names.join(', ')) : '';
}

function categoryTitle(categoryId) {
  const match = BROWSER_CATEGORIES.find((category) => category.id === categoryId);
  return match ? match.title : FAVORITES_HEADER_TEXT;
}

// chrome://extensions, the new tab, and a tab with no URL have nothing to
// autofill. The popup lists favorites there instead of treating the missing
// page as "MyPass not found".
// The Lock row's shortcut hint: the key chrome.commands reports for the lock-vault command, or
// nothing when the user has not assigned one (the row then shows no hint at all).
function lockShortcutLabel(commands) {
  const list = Array.isArray(commands) ? commands : [];
  const command = list.find((item) => item && item.name === 'lock-vault');
  return command && typeof command.shortcut === 'string' ? command.shortcut.trim() : '';
}

function isSiteUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch (e) {
    return false;
  }
}
const PAIRING_PANEL_TITLE_TEXT = i18n.t('pairingPanelTitle');
// Locked-panel auto refresh. One module-level handle so repeated showPanel('locked')
// calls cannot stack intervals and leaving the locked state always clears it.
const LOCKED_POLL_INTERVAL_MS = 2000;
let lockedPollHandle = null;
function startLockedPolling(reload) {
  if (lockedPollHandle !== null) return;
  lockedPollHandle = setInterval(reload, LOCKED_POLL_INTERVAL_MS);
}
function stopLockedPolling() {
  if (lockedPollHandle === null) return;
  clearInterval(lockedPollHandle);
  lockedPollHandle = null;
}
function isPairingChallengeFresh(startedAt, now) {
  if (!Number.isFinite(startedAt)) return false;
  const age = now - startedAt;
  return age >= 0 && age < PAIRING_CHALLENGE_TTL_MS;
}

function pairingStartErrorKey(response) {
  return response?.type === 'error' && response.message === 'pairing_throttled'
    ? 'pairingThrottled' : 'pairingStartFailed';
}

function normalizePairingCode(raw) {
  return String(raw).replace(/\D/g, '').slice(0, 6);
}

// letterFromTitle/colorForTitle (and the palette colorForTitle hashes into) moved to
// shared/entry-visuals.js so the inline panel can share them without drifting — see that
// file's header comment. popup.html loads entry-visuals.js as a <script> immediately before
// this one, so both names would already be globals in the browser — but several node tests
// (totpCircle, popup-fallback, totpPicker, passkeyPopup) require this file directly and drive
// it all the way into renderCredentials, so a bare global reference throws under node. require
// them there instead — the same three-world seam entry-visuals.js itself is built for.
// Bound as a namespace object, NOT destructured into `letterFromTitle`/`colorForTitle`
// names: popup.html loads entry-visuals.js as a classic <script> immediately before this
// one, so both scripts share ONE global scope, and entry-visuals.js declares those two
// names as top-level function declarations there. A top-level `const`/`let` here with the
// SAME names would be a lexical redeclaration of names the earlier script already put in
// the global environment — that is a load-time SyntaxError under
// GlobalDeclarationInstantiation, thrown before a single statement of this file runs (see
// ChromeExtension/tests/scriptScopes.test.js). Node can't see this: under `require`, this
// file is a CommonJS module with its own scope, so no collision exists there. Do not
// "simplify" this back into `const { letterFromTitle, colorForTitle } = ...`.
const entryVisuals = typeof require === 'function'
  ? require('./shared/entry-visuals.js')
  : { letterFromTitle: window.letterFromTitle, colorForTitle: window.colorForTitle };

// classifyGetCredentialsResponse is shared with the in-page panel
// (shared/bridge-status.js). isBase32Secret is shared with the page scanner
// (shared/base32.js). Same global-scope rule as entryVisuals above: popup.html
// loads those scripts first, so do not destructure their function names into
// top-level consts here.
const bridgeStatus = typeof require === 'function'
  ? require('./shared/bridge-status.js')
  : window.mypassBridgeStatus;
const base32 = typeof require === 'function'
  ? require('./shared/base32.js')
  : { isBase32Secret: window.isBase32Secret };
const passkeySiteHints = typeof require === 'function'
  ? require('./shared/passkey-sites.js')
  : window.mypassPasskeySites;
const { choosePasskeyPanel, preferredMatch, passkeyCeremonySummary, passkeyTargetSummary, createConfirmMessage } =
  typeof require === 'function' ? require('./shared/passkey-approval.js') : mypassPasskeyApproval;
const pageIdentifier = typeof require === 'function'
  ? require('./shared/page-identifier.js')
  : window.mypassPageIdentifier;
const autofillSettings = typeof require === 'function'
  ? require('./shared/autofill-settings.js')
  : window.mypassAutofillSettings;
const promptCardApi = typeof require === 'function'
  ? require('./shared/prompt-card.js')
  : window.mypassPromptCard;
const appearanceTheme = typeof require === 'function'
  ? require('./shared/theme.js')
  : window.mypassTheme;

function getPairingStorageArea() {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
    return chrome.storage.session;
  }
  return chrome.storage.local;
}

function readPairingStartedAt(cb) {
  getPairingStorageArea().get(PAIRING_STARTED_AT_KEY, (result) => {
    cb(result[PAIRING_STARTED_AT_KEY]);
  });
}

function clearPairingStartedAt(cb) {
  getPairingStorageArea().remove(PAIRING_STARTED_AT_KEY, cb);
}

const TOTP_AUTO_HIDE_MS = 5000;

// Live countdown ring, mirroring MyPass/UI/EntryDetail/TOTPCountdownRingView.swift:
// a green stroke whose arc length equals the REMAINING fraction of the 30 s TOTP
// window, shrinking clockwise from 12 o'clock and resetting to full each window.
const TOTP_RING_PERIOD_SECONDS = 30;
const TOTP_RING_CIRCUMFERENCE = 2 * Math.PI * 14;

function totpRemainingFraction(nowMs, periodSeconds = TOTP_RING_PERIOD_SECONDS) {
  const remaining = periodSeconds - ((nowMs / 1000) % periodSeconds);
  return remaining / periodSeconds;
}

function totpRingDashOffset(fraction, circumference) {
  return circumference * (1 - fraction);
}

// Single shared 1 Hz ticker for every ring currently on screen, started lazily
// when the first ring registers and torn down once the last one disconnects.
let totpRingRegistry = [];
let totpRingInterval = null;

function applyTotpRingOffset(entry, fraction, snap) {
  const offset = totpRingDashOffset(fraction, entry.circumference);
  const style = entry.svgCircleEl.style;
  if (snap) {
    // Window rollover: jump back to (near) full without animating backwards.
    style.transition = 'none';
    style.strokeDashoffset = String(offset);
    // Force a reflow so the "no transition" write lands before the class's own
    // 1 s linear transition is restored on the next line.
    void entry.svgCircleEl.offsetWidth;
    style.transition = '';
  } else {
    style.strokeDashoffset = String(offset);
  }
}

function tickTotpRings(nowMs = Date.now()) {
  // Self-clean mirroring the outside-click listener pattern: drop rings whose
  // host circle has left the DOM (list re-rendered), and once the registry is
  // empty stop the interval so node tests (and idle popups) don't keep ticking.
  totpRingRegistry = totpRingRegistry.filter((entry) => entry.hostEl.isConnected !== false);
  if (totpRingRegistry.length === 0) {
    if (totpRingInterval !== null) {
      clearInterval(totpRingInterval);
      totpRingInterval = null;
    }
    return;
  }

  const fraction = totpRemainingFraction(nowMs, TOTP_RING_PERIOD_SECONDS);
  const windowIndex = Math.floor(nowMs / 1000 / TOTP_RING_PERIOD_SECONDS);

  totpRingRegistry.forEach((entry) => {
    const rolledOver = windowIndex !== entry.lastWindowIndex;
    applyTotpRingOffset(entry, fraction, rolledOver);
    // The window rolled over while digits were revealed (not the copied flash) —
    // the shown code is now stale, so re-request it in place without touching
    // the auto-hide timer.
    if (rolledOver && entry.hostEl.classList.contains('revealed')) {
      entry.requestTotp().then((code) => {
        if (code) (entry.textEl || entry.hostEl).textContent = code;
      }).catch(() => {});
    }
    entry.lastWindowIndex = windowIndex;
  });
}

function registerTotpRing(entry, nowMs = Date.now()) {
  totpRingRegistry.push({
    ...entry,
    lastWindowIndex: Math.floor(nowMs / 1000 / TOTP_RING_PERIOD_SECONDS)
  });
  if (totpRingInterval === null) {
    totpRingInterval = setInterval(() => tickTotpRings(Date.now()), 1000);
  }
}

function shouldShowTotpCircle(hasTotp) {
  return hasTotp === true;
}

/// Shared by the ordinary credential list and the passkey picker rows, so the two
/// surfaces that can name "this entry has a passkey" always agree on markup/class.
const PASSKEY_GLYPH = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor"'
  + ' stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.75" cy="5.25" r="3"/>'
  + '<path d="M8.6 7.4 3 13v-2m2 0h2"/></svg>';

function buildPasskeyBadgeElement() {
  const badge = document.createElement('span');
  badge.className = 'passkey-badge';
  badge.textContent = i18n.t('passkeyBadge');
  return badge;
}

function createTotpCircleController(circleEl, requestTotp, options = {}) {
  const textEl = options.textEl || circleEl;
  let hideTimer = null;
  // "active" covers both the revealed-digits state and the copied-flash state — either
  // one must be dismissible by a second left-click or by clicking outside the circle.
  let active = false;

  function clearHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function showIdle() {
    clearHideTimer();
    active = false;
    textEl.textContent = '';
    circleEl.classList.remove('revealed', 'copied');
  }

  function showDigits(code) {
    active = true;
    textEl.textContent = code;
    circleEl.classList.add('revealed');
    circleEl.classList.remove('copied');
    clearHideTimer();
    hideTimer = setTimeout(showIdle, TOTP_AUTO_HIDE_MS);
  }

  function showCopiedFlash() {
    active = true;
    textEl.textContent = i18n.t('copied');
    circleEl.classList.add('copied');
    circleEl.classList.remove('revealed');
    clearHideTimer();
    hideTimer = setTimeout(showIdle, TOTP_AUTO_HIDE_MS);
  }

  function handleLeftClick(event) {
    event.stopPropagation();
    if (active) {
      showIdle();
      return;
    }
    requestTotp().then((code) => {
      if (code) showDigits(code);
    }).catch(() => {});
  }

  function handleContextMenu(event) {
    event.preventDefault();
    event.stopPropagation();
    requestTotp().then((code) => {
      if (!code) return;
      navigator.clipboard.writeText(code).then(showCopiedFlash).catch(() => {});
    }).catch(() => {});
  }

  function handleMouseDown(event) {
    event.stopPropagation();
  }

  function handleOutsideClick(event) {
    // Self-clean once this row's circle has been removed from the DOM (e.g.
    // renderCredentials re-rendered the list on retry/unlock) — otherwise this
    // document-level listener would accumulate across every re-render.
    if (circleEl.isConnected === false) {
      document.removeEventListener('click', handleOutsideClick, true);
      return;
    }
    if (active && !circleEl.contains(event.target)) {
      showIdle();
    }
  }

  circleEl.addEventListener('mousedown', handleMouseDown);
  circleEl.addEventListener('click', handleLeftClick);
  circleEl.addEventListener('contextmenu', handleContextMenu);
  // Capture phase: a sibling circle's own click handler calls stopPropagation on the
  // bubble phase, which would otherwise stop this document-level listener from ever
  // seeing clicks on OTHER circles/rows. Capture runs before that stopPropagation.
  document.addEventListener('click', handleOutsideClick, true);

  return { showIdle, showDigits, showCopiedFlash };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function buildTotpRingSvg() {
  const ring = document.createElementNS(SVG_NS, 'svg');
  ring.setAttribute('viewBox', '0 0 32 32');
  ring.setAttribute('class', 'totp-ring');
  ring.setAttribute('aria-hidden', 'true');
  ring.setAttribute('focusable', 'false');

  const ringCircle = document.createElementNS(SVG_NS, 'circle');
  ringCircle.setAttribute('cx', '16');
  ringCircle.setAttribute('cy', '16');
  ringCircle.setAttribute('r', '14');
  ringCircle.setAttribute('fill', 'none');
  ringCircle.setAttribute('stroke', 'currentColor');
  ringCircle.setAttribute('stroke-width', '2');
  ringCircle.setAttribute('stroke-linecap', 'round');
  ringCircle.setAttribute('transform', 'rotate(-90 16 16)');
  ringCircle.setAttribute('stroke-dasharray', String(TOTP_RING_CIRCUMFERENCE));
  const initialFraction = totpRemainingFraction(Date.now(), TOTP_RING_PERIOD_SECONDS);
  ringCircle.style.strokeDashoffset = String(totpRingDashOffset(initialFraction, TOTP_RING_CIRCUMFERENCE));

  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('cx', '16');
  track.setAttribute('cy', '16');
  track.setAttribute('r', '14');
  track.setAttribute('fill', 'none');
  track.setAttribute('class', 'totp-track');
  track.setAttribute('stroke-width', '2');
  ring.appendChild(track);
  ring.appendChild(ringCircle);
  return { ring, ringCircle };
}

let totpLabelSequence = 0;

function buildTotpCircleElement(credential, url) {
  const circle = document.createElement('button');
  circle.type = 'button';
  circle.className = 'totp-circle';
  circle.setAttribute('aria-label', i18n.t('showVerificationCode'));
  circle.title = i18n.t('showVerificationCode');

  const requestTotp = () => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'getTotp', id: credential.id, url }, (response) => {
      if (response && response.type === 'totp' && response.code) {
        resolve(response.code);
      } else {
        reject(new Error('getTotp failed'));
      }
    });
  });

  // The digits sit beside the ring. Updating the label leaves the ring in place.
  const { ring, ringCircle } = buildTotpRingSvg();
  circle.appendChild(ring);

  const label = document.createElement('span');
  label.className = 'totp-circle-label';
  label.id = 'totp-value-' + ++totpLabelSequence;
  circle.setAttribute('aria-describedby', label.id);
  circle.appendChild(label);
  const idle = document.createElement('span');
  idle.className = 'totp-circle-idle';
  idle.textContent = i18n.t('code');
  idle.setAttribute('aria-hidden', 'true');
  circle.appendChild(idle);

  createTotpCircleController(circle, requestTotp, { textEl: label });

  registerTotpRing({
    hostEl: circle,
    textEl: label,
    svgCircleEl: ringCircle,
    circumference: TOTP_RING_CIRCUMFERENCE,
    requestTotp
  });

  return circle;
}

function validateTotpPasteInput(raw) {
  const trimmed = (raw || '').trim();
  if (trimmed.toLowerCase().startsWith('otpauth://totp/')) {
    return { valid: true, value: trimmed };
  }
  if (isBase32PasteSecret(trimmed)) {
    return { valid: true, value: trimmed.replace(/\s+/g, '').toUpperCase() };
  }
  return { valid: false, value: null };
}

function isBase32PasteSecret(candidate) {
  return base32.isBase32Secret(candidate);
}

// Shared by the picker row click handler and routeTotpCandidate's zero/one-match
// branches so a proposeSaveTotp round-trip's actual outcome is reported instead of
// always claiming success.
function describeSaveProposalOutcome(response) {
  if (response && response.type === 'saveProposalAccepted') return i18n.t('openedInMyPass');
  if (response && response.type === 'locked') return i18n.t('unlockMyPassFirst');
  if (response && response.type === 'pairingRequired') return i18n.t('connectToMyPassFirst');
  if (response && response.message) return response.message;
  return i18n.t('couldntReachMyPass');
}

// Assigned once the DOM is wired up below: renderTotpPicker needs `listEl` and
// `buildLetterAvatarElement`, routeTotpCandidate needs renderTotpPicker, and
// requestPendingPrompt needs `showPanel` and the prompt panel. Declared here (rather
// than only inside the DOM block) so module.exports at the bottom of this file can see them.
let renderCredentials = null;
let renderTotpPicker = null;
let routeTotpCandidate = null;
let requestPendingPrompt = null;
let handleAddTotpClick = null;
let requestPageTotpCandidate = null;
let requestPageNewPasswordField = null;
let requestPageIdentifier = null;
let handleGeneratePasswordClick = null;
let rehydratePendingPasskeyCeremony = null;
let renderPasskeyCeremonyPanel = null;
let renderPasskeyPicker = null;
let sendPasskeyCreateConfirm = null;
let sendPasskeyGetApprove = null;
let sendPasskeyCancel = null;
let initPasskeySettingsToggle = null;
let refreshPasskeyProxy = null;
let initPasskeyPopupUI = null;
let presentLockedPanel = null;
let submitUnlockPassword = null;
let unlockWithDevice = null;
let startLaunchFlow = null;

const PENDING_PASSKEY_KEY = 'pendingPasskeyCeremony';
const LAST_PASSKEY_FAILURE_KEY = 'lastPasskeyFailure';

// The localised name of an address form the content script reported: a shipping or billing
// purpose plus its position on the page. A report without them (an older content script) falls
// back to its opaque label.
// The popup's people-and-addresses listing as the credentialList every list renders: people
// (entryType Person, with their linked address ids) first, then the unlinked addresses. Any other
// answer (locked, pairing, a failed listing) passes through unchanged.
function identityListAsCredentials(response) {
  if (!response || response.type !== 'identityList' || !Array.isArray(response.entries)) return response;
  return {
    type: 'credentialList',
    credentials: response.entries
      .filter((entry) => entry && typeof entry.id === 'string' && typeof entry.title === 'string')
      .map((entry) => ({
        id: entry.id,
        title: entry.title,
        username: typeof entry.username === 'string' ? entry.username : '',
        entryType: entry.kind === 'person' ? 'Person' : 'Address',
        addressIds: entry.kind === 'person' && Array.isArray(entry.addressIds) ? entry.addressIds : [],
        hasTotp: false,
        hasPasskey: false,
      })),
  };
}

function addressFormName(form) {
  if (form && Number.isInteger(form.number)) {
    const key = form.purpose === 'shipping' ? 'addressFormShipping'
      : form.purpose === 'billing' ? 'addressFormBilling'
        : form.purpose === 'person' ? 'addressFormPerson' : 'addressFormGeneric';
    return i18n.t(key, String(form.number));
  }
  return String((form && form.label) || '').toLowerCase();
}

if (typeof document !== 'undefined') {
  i18n.apply(document);
  const lockedPanel = document.getElementById('locked-panel');
  const lockedTitleEl = document.getElementById('locked-title');
  const lockedHelperEl = document.getElementById('locked-helper');
  const unlockForm = document.getElementById('unlock-form');
  const unlockPassword = document.getElementById('unlock-password');
  const unlockRevealBtn = document.getElementById('unlock-reveal-btn');
  const unlockSubmitBtn = document.getElementById('unlock-submit-btn');
  const unlockDeviceBtn = document.getElementById('unlock-device-btn');
  const unlockErrorEl = document.getElementById('unlock-error');
  const touchIdView = document.getElementById('touch-id-view');
  const touchIdBtn = document.getElementById('touch-id-btn');
  document.getElementById('touch-id-caption').textContent = i18n.t('touchIdCaption');
  touchIdBtn.textContent = i18n.t('unlockWithTouchId');
  const touchIdErrorEl = document.getElementById('touch-id-error');
  const usePasswordBtn = document.getElementById('use-password-btn');
  const tryTouchIdBtn = document.getElementById('try-touch-id-btn');
  const launchAppBtn = document.getElementById('launch-app-btn');
  const initialTouch = { first: false, showDevice: false, method: 'device', failures: 0, blocked: false, inFlight: false };
  const touch = { ...initialTouch };
  // One automatic prompt per popup opening: a cancel waits for a press or the next opening.
  let mayAutoPrompt = true;
  let lockedMode = null;
  let unlockPanelRevision = 0;
  let unlockBusy = false;
  let unlockActionRevision = 0;
  let optionsPending = false;
  let throttleTimer = null;
  let retryDeadline = 0;
  let launchTried = false;
  let launchPollTimer = null;
  let launchDeadlineTimer = null;

  const emptyPanel = document.getElementById('empty-panel');
  const emptyTitleEl = document.getElementById('empty-title');
  const emptyAddLogin = document.getElementById('empty-add-login');
  const browseScope = document.getElementById('browse-scope');
  const copyStatus = document.getElementById('copy-status');
  emptyTitleEl.textContent = EMPTY_LIST_TITLE_TEXT;

  const listPanel = document.getElementById('list-panel');
  const listHeaderEl = document.getElementById('list-header');
  const listEl = document.getElementById('list');
  const socialRow = document.getElementById('site-social-sign-in');
  const socialMark = document.getElementById('site-social-sign-in-mark');
  const socialText = document.getElementById('site-social-sign-in-text');
  const socialPicker = document.getElementById('site-social-sign-in-picker');
  const socialChoices = document.getElementById('site-social-sign-in-choices');
  const socialActions = document.getElementById('site-social-sign-in-actions');
  const socialError = document.getElementById('site-social-sign-in-error');
  const rememberSignIn = document.getElementById('social-sign-in-remember');
  const dismissSignIn = document.getElementById('social-sign-in-dismiss');
  const neverAskSignIn = document.getElementById('social-sign-in-never');
  const clearSignInExceptions = document.getElementById('clear-social-sign-in-never-ask');
  const identifierOfferEl = document.getElementById('identifier-offer');
  const identifierOfferTextEl = document.getElementById('identifier-offer-text');
  const identifierOfferActionsEl = document.getElementById('identifier-offer-actions');
  if (identifierOfferEl) identifierOfferEl.hidden = true;

  const pairingPanel = document.getElementById('pairing-panel');
  const pairingTitleEl = document.getElementById('pairing-title');
  pairingTitleEl.textContent = PAIRING_PANEL_TITLE_TEXT;
  const codeEntry = document.getElementById('code-entry');
  const codeInput = document.getElementById('code-input');
  const submitCodeBtn = document.getElementById('submit-code-btn');
  const pairingErrorEl = document.getElementById('pairing-error');
  let pairingChecked = false;
  let reusedPairingChallenge = false;

  const passkeyCheckingPanel = document.getElementById('passkey-checking-panel');
  // A save-login / save-2FA / settings prompt raised by the page for this tab. Like a passkey
  // ceremony it owns the popup while it is shown; a ceremony still outranks it.
  const promptPanel = document.getElementById('prompt-panel');
  const promptCardRoot = document.getElementById('prompt-card-root');
  let promptOwnsPopup = false;
  let promptController = null;
  let promptRevision = 0;
  let pendingPasskeyOwnsPopup = false;
  let visiblePasskeyFailure = null;
  let activePasskeyRequestId = null;
  let passkeyPopupClaim = null;
  let pendingPasskeyRevision = 0;
  let ordinaryPopupInitialized = false;
  let passkeySettingsInitialized = false;
  const passkeySavePanel = document.getElementById('passkey-save-panel');
  const passkeyReplacePanel = document.getElementById('passkey-replace-panel');
  const passkeyUsePanel = document.getElementById('passkey-use-panel');
  const passkeyPickerPanel = document.getElementById('passkey-picker-panel');
  const passkeyPickerListEl = document.getElementById('passkey-picker-list');
  const browserChrome = document.getElementById('browser-chrome');
  const vaultSearch = document.getElementById('vault-search');
  const categoryBtn = document.getElementById('category-btn');
  const categoryWrap = document.getElementById('category-wrap');
  const categoryMenu = document.getElementById('category-menu');
  const addEntryBtn = document.getElementById('add-entry-btn');
  const addEntryMenu = document.getElementById('add-entry-menu');
  const moreMenuBtn = document.getElementById('more-menu-btn');
  const moreMenu = document.getElementById('more-menu');
  const openAppMenuBtn = document.getElementById('open-app-menu-btn');
  const passwordGeneratorMenuBtn = document.getElementById('password-generator-menu-btn');
  const lockVaultBtn = document.getElementById('lock-vault-btn');
  const lockShortcutHint = document.getElementById('lock-shortcut-hint');
  const helpMenuBtn = document.getElementById('help-menu-btn');
  const helpPopover = document.getElementById('help-popover');
  const helpBackBtn = document.getElementById('help-back-btn');
  const lockErrorEl = document.getElementById('lock-vault-error');
  let addEntryItems = [];

  const addTotpSection = document.getElementById('add-totp-section');
  const addTotpBtn = document.getElementById('add-totp-btn');
  const totpPasteInput = document.getElementById('totp-paste-input');
  const addTotpErrorEl = document.getElementById('add-totp-error');
  // Belt-and-suspenders alongside popup.html's static `hidden` attribute (same idiom as
  // PANEL_SECTIONS/showPanel always setting `.hidden = true` before selectively revealing):
  // the section must only appear once a real 2FA candidate is in context.
  addTotpSection.hidden = true;

  const hostedCardOpen = document.getElementById('hosted-card-open');
  const hostedCardPanel = document.getElementById('hosted-card-panel');
  const hostedCardStatus = document.getElementById('hosted-card-status');
  const hostedCardOptions = document.getElementById('hosted-card-options');
  let hostedCardView = 0;
  let hostedCardPort = null;
  let currentTabId = null;
  let currentDocumentId = null;
  let hostedCardScan = 0;
  let hostedCardCandidate = false;
  let hostedCardActionAllowed = false;

  const generatePasswordSection = document.getElementById('generate-password-section');
  const generatePasswordBtn = document.getElementById('generate-password-btn');
  const generatePasswordErrorEl = document.getElementById('generate-password-error');
  generatePasswordSection.hidden = true;

  // Set by queryCredentials for every credential lookup (initial load, retries, and
  // post-pairing/post-unlock re-checks) so the Add-2FA button can reuse the active tab's
  // URL without re-querying chrome.tabs itself.
  let currentTabUrl = null;
  // 'site' looks up logins for currentTabUrl. 'favorites' is the chrome:// and
  // empty-tab list. Retries, unlock polling, and the post-pairing refresh follow it.
  let popupContext = { kind: 'category', category: 'favorites' };
  let latestPasskeyProxyStatus = null;
  let matchedSiteCredentials = [];
  let currentPageIdentifier = null;
  let identifierRequestId = 0;
  let listOwnedByTotpPicker = false;
  let selectedCategory = 'favorites';
  let browseRequestId = 0;
  // A confirmed sign-in header kept on screen while the same site list reloads after Remember.
  let keptSocialSignIn = null;

  // Status and site lookup arrive independently. Recompute from current context
  // at either callback, including when switching into search or global browsing.
  function renderPasskeyProxyStatus() {
    const el = document.getElementById('passkey-proxy-status');
    el.textContent = passkeyProxyStatusText(latestPasskeyProxyStatus, popupContext, matchedSiteCredentials);
    el.hidden = !el.textContent;
  }

  const PANEL_SECTIONS = [
    lockedPanel,
    emptyPanel,
    listPanel,
    pairingPanel,
    passkeyCheckingPanel,
    document.getElementById('passkey-failure-panel'),
    passkeySavePanel,
    passkeyReplacePanel,
    passkeyUsePanel,
    passkeyPickerPanel,
    promptPanel,
    hostedCardPanel
  ];

  const PASSKEY_PANELS = ['passkey-failure', 'passkey-checking', 'passkey-save', 'passkey-replace', 'passkey-use', 'passkey-picker'];

  // The two header dropdowns ("+" and "more") share one keyboard model, the WAI-ARIA menu
  // button: the button opens its menu and focuses the first row (ArrowUp: the last row), the
  // arrows and Home/End move between rows, Escape closes and returns focus to the button, Tab
  // closes. Only one dropdown (or the help card) is open at a time.
  function dropdownMenu(button, menu, items) {
    function rows() {
      return items().filter((item) => item && !item.hidden && !item.disabled);
    }
    function focusAt(index) {
      const list = rows();
      if (list.length) list[(index + list.length) % list.length].focus?.();
    }
    function open(focusIndex) {
      closeHeaderMenus();
      categoryMenu.hidden = true;
      lockErrorEl.hidden = true;
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      focusAt(focusIndex);
    }
    function close(returnFocus) {
      if (menu.hidden) return;
      menu.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      if (returnFocus) button.focus?.();
    }
    button.addEventListener('click', () => {
      if (menu.hidden) open(0);
      else close(false);
    });
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault?.();
      open(event.key === 'ArrowUp' ? -1 : 0);
    });
    menu.addEventListener('keydown', (event) => {
      const current = rows().indexOf(event.target);
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault?.();
          focusAt(current + 1);
          break;
        case 'ArrowUp':
          event.preventDefault?.();
          focusAt(current < 0 ? -1 : current - 1);
          break;
        case 'Home':
          event.preventDefault?.();
          focusAt(0);
          break;
        case 'End':
          event.preventDefault?.();
          focusAt(-1);
          break;
        case 'Escape':
          event.preventDefault?.();
          close(true);
          break;
        case 'Tab':
          close(false);
          break;
        default:
          break;
      }
    });
    return { open, close };
  }

  const addEntryDropdown = dropdownMenu(addEntryBtn, addEntryMenu, () => addEntryItems);
  const moreDropdown = dropdownMenu(moreMenuBtn, moreMenu, () => [
    openAppMenuBtn, passwordGeneratorMenuBtn, lockVaultBtn, clearSignInExceptions, helpMenuBtn
  ]);

  function closeHelp(returnFocus) {
    if (helpPopover.hidden) return;
    helpPopover.hidden = true;
    if (returnFocus) moreMenuBtn.focus?.();
  }

  function closeHeaderMenus() {
    addEntryDropdown.close(false);
    moreDropdown.close(false);
    closeHelp(false);
  }

  function showPanel(name) {
    if (pendingPasskeyOwnsPopup && !PASSKEY_PANELS.includes(name)) return false;
    if (promptOwnsPopup && name !== 'prompt' && !PASSKEY_PANELS.includes(name)) return false;
    if (name !== 'locked' && lockedMode !== null) clearUnlockPanel();
    for (const section of PANEL_SECTIONS) {
      section.hidden = true;
    }
    hostedCardActionAllowed = name !== 'hosted-card' && !PASSKEY_PANELS.includes(name) && name !== 'prompt';
    hostedCardOpen.hidden = !hostedCardActionAllowed || !hostedCardCandidate;
    if (name !== 'hosted-card') {
      hostedCardView++;
      hostedCardPort?.disconnect();
      hostedCardPort = null;
    }
    if (name === 'locked' || name === 'hosted-card') {
      addTotpSection.hidden = true;
      generatePasswordSection.hidden = true;
    }
    // Approval owns the popup; unrelated actions must not interrupt a ceremony.
    if (PASSKEY_PANELS.includes(name) || name === 'prompt') {
      addTotpSection.hidden = true;
      generatePasswordSection.hidden = true;
    }
    document.getElementById('passkey-diagnostics').hidden = PASSKEY_PANELS.includes(name) || name === 'prompt';
    document.getElementById('site-passkey-hint').hidden = true;
    hideSocialSignIn();
    const browse = name === 'credential-list' || name === 'empty';
    const enteringBrowse = browse && browserChrome.hidden;
    browserChrome.hidden = !browse;
    vaultSearch.hidden = !browse;
    if (enteringBrowse) vaultSearch.focus?.({ preventScroll: true });
    emptyAddLogin.hidden = true;
    addEntryBtn.hidden = !browse;
    moreMenuBtn.hidden = !browse;
    categoryWrap.hidden = !browse;
    if (!browse) {
      closeHeaderMenus();
      lockErrorEl.hidden = true;
      closeCategoryMenu();
      browseScope.textContent = '';
    }
    switch (name) {
      case 'hosted-card':
        hostedCardPanel.hidden = false;
        document.getElementById('hosted-card-title').focus?.();
        break;
      case 'prompt':
        promptPanel.hidden = false;
        break;
      case 'passkey-failure':
        document.getElementById('passkey-failure-panel').hidden = false;
        break;
      case 'passkey-checking':
        passkeyCheckingPanel.hidden = false;
        break;
      case 'passkey-save':
        passkeySavePanel.hidden = false;
        break;
      case 'passkey-replace':
        passkeyReplacePanel.hidden = false;
        break;
      case 'passkey-use':
        passkeyUsePanel.hidden = false;
        break;
      case 'passkey-picker':
        passkeyPickerPanel.hidden = false;
        break;
      case 'locked':
        lockedPanel.hidden = false;
        break;
      case 'empty':
        emptyPanel.hidden = false;
        break;
      case 'credential-list':
        listPanel.hidden = false;
        break;
      case 'pairing':
        pairingPanel.hidden = false;
        break;
      default:
        break;
    }
    if (PASSKEY_PANELS.includes(name)) document.getElementById(name + '-title').focus?.();
    return true;
  }

  function setPairingError(text) {
    if (text) {
      pairingErrorEl.textContent = text;
      pairingErrorEl.hidden = false;
    } else {
      pairingErrorEl.textContent = '';
      pairingErrorEl.hidden = true;
    }
  }

  function showPairingPanel() {
    if (!showPanel('pairing') || pairingChecked) return;
    pairingChecked = true;
    readPairingStartedAt((startedAt) => {
      reusedPairingChallenge = isPairingChallengeFresh(startedAt, Date.now());
      if (reusedPairingChallenge) revealCodeEntry();
      else startPairingFlow();
    });
  }

  function hidePairingPanel() {
    codeEntry.hidden = true;
    codeInput.value = '';
    setPairingError('');
  }

  function revealCodeEntry() {
    codeEntry.hidden = false;
    codeInput.focus?.();
  }

  function buildLetterAvatarElement(title) {
    const avatar = document.createElement('span');
    avatar.className = 'letter-avatar';
    avatar.style.backgroundColor = entryVisuals.colorForTitle(title);
    avatar.setAttribute('role', 'img');
    avatar.setAttribute(
      'aria-label',
      title.trim() ? i18n.t('iconFor', title) : i18n.t('iconForUntitled')
    );
    const letter = document.createElement('span');
    letter.className = 'letter-avatar-letter';
    letter.textContent = entryVisuals.letterFromTitle(title);
    avatar.appendChild(letter);
    return avatar;
  }

  function openSavedEntry(credential, passkeyOnly) {
    if (!isSiteUrl(credential.url)) return;
    chrome.tabs.create({ url: credential.url, active: true }, (tab) => {
      if (passkeyOnly || !tab || typeof tab.id !== 'number') {
        window.close();
        return;
      }
      chrome.runtime.sendMessage({
        type: 'armOpenAndFill',
        tabId: tab.id,
        id: credential.id,
        url: credential.url
      }, () => window.close());
    });
  }

  // The action stays out of ordinary pages. Eligibility here uses only browser navigation
  // metadata, so opening the popup sends no discovery messages to page scripts.
  async function refreshHostedCardAction() {
    const scan = ++hostedCardScan;
    if (currentTabId === null || !chrome.webNavigation?.getAllFrames) return;
    const frames = await chrome.webNavigation.getAllFrames({ tabId: currentTabId }).catch(() => null);
    if (scan !== hostedCardScan) return;
    const topUrl = frames?.find(frame => frame.frameId === 0)?.url;
    const topOrigin = popupUrlMatch.isHttpsAddressPage(topUrl) ? new URL(topUrl).origin : null;
    hostedCardCandidate = topOrigin !== null && frames.some(frame => frame.frameId > 0
      && popupUrlMatch.isHttpsAddressPage(frame.url) && new URL(frame.url).origin !== topOrigin);
    hostedCardOpen.hidden = !hostedCardActionAllowed || !hostedCardCandidate;
  }

  chrome.webNavigation?.onCommitted?.addListener(({ tabId }) => {
    if (tabId === currentTabId) void refreshHostedCardAction();
  });

  function sendHostedCardMessage(port, message) {
    return new Promise(resolve => {
      function finish(result) {
        port.onMessage.removeListener(finish);
        port.onDisconnect.removeListener(disconnected);
        resolve(result);
      }
      function disconnected() {
        void chrome.runtime.lastError;
        finish(null);
      }
      port.onMessage.addListener(finish);
      port.onDisconnect.addListener(disconnected);
      try { port.postMessage(message); } catch { finish(null); }
    });
  }

  function hostedCardButton(className, text, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    button.addEventListener('click', event => { if (event.isTrusted && !button.disabled) action(); });
    return button;
  }

  function hostedCardText(parent, text, className = '') {
    const line = document.createElement('span');
    line.className = className;
    line.textContent = text;
    parent.appendChild(line);
  }

  function appendHostedCardHost(parent, label, host, className) {
    const row = document.createElement('span');
    row.className = className;
    const caption = document.createElement('span');
    caption.className = 'hosted-card-host-label';
    caption.textContent = label;
    const value = document.createElement('bdi');
    value.className = 'hosted-card-host-value';
    value.textContent = host;
    row.appendChild(caption);
    row.appendChild(value);
    parent.appendChild(row);
  }

  function appendHostedCardRecipient(parent, group) {
    appendHostedCardHost(parent, i18n.t('hostedCardRecipient'), group.recipient, 'hosted-card-destination');
    for (const host of group.via) appendHostedCardHost(parent, i18n.t('hostedCardVia'), host, 'hosted-card-via');
  }

  function hostedCardFields(group) {
    const labels = {
      number: i18n.t('hostedCardNumber'), holder: i18n.t('hostedCardHolder'),
      expiry: i18n.t('hostedCardExpiry'), expMonth: i18n.t('hostedCardMonth'),
      expYear: i18n.t('hostedCardYear'), cvc: i18n.t('hostedCardCvc'),
    };
    return group.kinds.map(kind => labels[kind]).join(', ');
  }

  function renderHostedCardRows(view, context, group) {
    hostedCardOptions.replaceChildren();
    const hosts = document.createElement('div');
    hosts.className = 'hosted-card-hosts';
    hosts.id = 'hosted-card-hosts';
    appendHostedCardHost(hosts, i18n.t('hostedCardTop'), context.topHost, 'hosted-card-top');
    appendHostedCardRecipient(hosts, group);
    hostedCardOptions.appendChild(hosts);
    hostedCardText(hostedCardOptions, i18n.t('hostedCardFields', hostedCardFields(group)));
    if (group.frames > 1) hostedCardText(hostedCardOptions, i18n.t('hostedCardSplit', group.frames));
    hostedCardStatus.className = 'panel-helper';
    hostedCardStatus.textContent = i18n.t('hostedCardChoose');
    const buttons = context.cards.map(card => {
      const cardTitle = [card.brand, '•••• ' + card.last4].join(' ');
      const button = hostedCardButton('credential-row hosted-card-choice', '', async () => {
        for (const button of buttons) button.disabled = true;
        hostedCardStatus.textContent = i18n.t('hostedCardChecking');
        const result = await sendHostedCardMessage(hostedCardPort, {
          type: 'fillHostedCard', token: context.token, groupId: group.id, id: card.id,
        });
        if (view !== hostedCardView) return;
        hostedCardOptions.replaceChildren();
        hostedCardStatus.textContent = result?.type === 'hostedCardFilled'
          ? i18n.t('hostedCardFilled') : hostedCardFailure(result);
      });
      const tile = buildLetterAvatarElement(card.brand);
      tile.setAttribute('aria-hidden', 'true');
      button.appendChild(tile);
      const text = document.createElement('span');
      text.className = 'credential-text';
      for (const [value, className] of [[cardTitle, 'credential-title'], [card.holder, 'credential-username']]) {
        if (!value) continue;
        const line = document.createElement('span');
        line.className = className;
        line.textContent = value;
        text.appendChild(line);
      }
      button.appendChild(text);
      const fill = document.createElement('span');
      fill.className = 'btn-primary';
      fill.textContent = i18n.t('fill');
      button.appendChild(fill);
      button.setAttribute('aria-label', [fill.textContent, cardTitle, card.holder].filter(Boolean).join(': '));
      button.setAttribute('aria-describedby', hosts.id);
      return button;
    });
    buttons.forEach(button => hostedCardOptions.appendChild(button));
    buttons[0]?.focus?.({ preventScroll: true });
  }

  function hostedCardFailure(result) {
    if (result?.type === 'locked') return LOCKED_TITLE_TEXT;
    if (result?.type === 'pairingRequired') return i18n.t('addressConnectAgain');
    return i18n.t('hostedCardUnavailable');
  }

  hostedCardOpen.addEventListener('click', async event => {
    if (!event.isTrusted || !showPanel('hosted-card')) return;
    const view = ++hostedCardView;
    browseRequestId++;
    hostedCardOptions.replaceChildren();
    hostedCardStatus.textContent = i18n.t('hostedCardChecking');
    const [tab] = await new Promise(resolve => chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
      resolve(chrome.runtime.lastError ? [] : tabs);
    }));
    if (view !== hostedCardView) return;
    if (tab) hostedCardPort = chrome.runtime.connect({ name: 'hostedCardPopup' });
    const result = tab && await sendHostedCardMessage(hostedCardPort, { type: 'prepareHostedCard', tabId: tab.id });
    if (view !== hostedCardView) return;
    if (result?.type !== 'hostedCardChoices' || !result.cards.length) {
      hostedCardStatus.textContent = hostedCardFailure(result);
    } else if (result.groups.length === 1) {
      renderHostedCardRows(view, result, result.groups[0]);
    } else {
      hostedCardStatus.textContent = i18n.t('hostedCardChooseRecipient');
      appendHostedCardHost(hostedCardOptions, i18n.t('hostedCardTop'), result.topHost, 'hosted-card-top');
      for (const group of result.groups) {
        const recipient = hostedCardButton('btn-secondary address-fill-option hosted-card-recipient', '',
          () => renderHostedCardRows(view, result, group));
        appendHostedCardRecipient(recipient, group);
        hostedCardText(recipient, hostedCardFields(group), 'hosted-card-host-label');
        hostedCardOptions.appendChild(recipient);
      }
    }
  });
  document.getElementById('hosted-card-back').addEventListener('click', () => {
    hostedCardView++;
    hostedCardPort?.disconnect();
    hostedCardPort = null;
    hostedCardOptions.replaceChildren();
    reloadCurrentContext();
  });

  function addressFillError(response) {
    if (response && response.type === 'locked') return i18n.t('addressUnlockAgain');
    if (response && response.type === 'pairingRequired') return i18n.t('addressConnectAgain');
    const messages = {
      address_no_form: i18n.t('addressNoForm'),
      address_page_changed: i18n.t('addressPageChanged'),
      address_form_changed: i18n.t('addressFormChanged'),
      address_no_values: i18n.t('addressNoValues'),
      address_disabled: i18n.t('addressTurnOn'),
    };
    return messages[response && response.code] || i18n.t('addressFillFailed');
  }

  // An Address row fills its address; a Person row fills the person with its default linked
  // address, or with `addressId` when the user picked one in the address picker.
  function beginAddressFill(credential, addressId) {
    if (!popupUrlMatch.isHttpsAddressPage(currentTabUrl)) return;
    const person = credential.entryType === 'Person';
    const requestId = ++browseRequestId;
    listEl.innerHTML = '';
    listHeaderEl.textContent = i18n.t('addressChecking');
    listHeaderEl.hidden = false;
    const chooser = document.createElement('li');
    chooser.className = 'address-fill-chooser';
    listEl.appendChild(chooser);
    const messageEl = document.createElement('p');
    messageEl.setAttribute('role', 'status');
    chooser.appendChild(messageEl);
    const fillFromPage = () => {
      chrome.runtime.sendMessage({ type: 'prepareAddressFill', person }, (response) => {
        const runtimeError = chrome.runtime.lastError;
        if (requestId !== browseRequestId) return;
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'btn-secondary address-fill-back';
        back.textContent = i18n.t('addressBack');
        back.addEventListener('click', () => selectCategory('addresses'));
        if (runtimeError || !response || response.type !== 'addressForms') {
          listHeaderEl.textContent = i18n.t('addressNotFilled');
          messageEl.textContent = addressFillError(response);
          chooser.appendChild(back);
          return;
        }
        listHeaderEl.textContent = i18n.t('addressFillHeader');
        messageEl.textContent = i18n.t('addressSendTo', [credential.title, new URL(response.url).host]);
        const focused = response.forms.filter((form) => form.focused);
        const forms = focused.length === 1 ? focused : response.forms;
        const buttons = [];
        forms.forEach((form) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn-secondary address-fill-option';
          button.textContent = i18n.t('addressFillOption', [addressFormName(form), form.fields]);
          button.addEventListener('click', (event) => {
            if (!event.isTrusted) return;
            buttons.forEach((item) => { item.disabled = true; });
            messageEl.textContent = i18n.t('addressFilling');
            const fill = person
              ? { type: 'fillPerson', token: response.token, groupId: form.id, id: credential.id }
              : { type: 'fillAddress', token: response.token, groupId: form.id, id: credential.id };
            if (person && addressId) fill.addressId = addressId;
            chrome.runtime.sendMessage(fill, (result) => {
              const failed = chrome.runtime.lastError;
              if (requestId !== browseRequestId) return;
              if (!failed && result && result.type === 'addressFilled') {
                messageEl.textContent = i18n.t('addressFilled', result.filled);
              } else {
                messageEl.textContent = addressFillError(result);
              }
            });
          });
          buttons.push(button);
          chooser.appendChild(button);
        });
        chooser.appendChild(back);
      });
    };
    const area = chrome.storage && chrome.storage.local;
    const settingsKey = autofillSettings.AUTOFILL_SETTINGS_KEY;
    if (!area || typeof area.get !== 'function') {
      fillFromPage();
      return;
    }
    area.get([settingsKey], (stored) => {
      if (requestId !== browseRequestId) return;
      if (chrome.runtime && chrome.runtime.lastError) {
        fillFromPage();
        return;
      }
      const settings = autofillSettings.normalizeAutofillSettings(stored && stored[settingsKey]);
      if (settings.showAddresses) {
        fillFromPage();
        return;
      }
      listHeaderEl.textContent = i18n.t('addressSuggestionsOff');
      messageEl.textContent = i18n.t('addressTurnOn');
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'btn-secondary address-fill-back';
      back.textContent = i18n.t('addressBack');
      back.addEventListener('click', () => selectCategory('addresses'));
      chooser.appendChild(back);
    });
  }

  // The address picker of a Person row: its linked addresses first, then every other one. Only
  // ids and titles are listed; choosing one starts the person fill with that address.
  function beginAddressPicker(credential) {
    if (!popupUrlMatch.isHttpsAddressPage(currentTabUrl)) return;
    const requestId = ++browseRequestId;
    listEl.innerHTML = '';
    listHeaderEl.textContent = i18n.t('addressPickerHeader', credential.title);
    listHeaderEl.hidden = false;
    chrome.runtime.sendMessage({ type: 'getIdentityList' }, (response) => {
      void chrome.runtime.lastError;
      if (requestId !== browseRequestId) return;
      const addresses = response && response.type === 'identityList' && Array.isArray(response.addresses)
        ? response.addresses : [];
      const own = (response && Array.isArray(response.entries) ? response.entries : [])
        .find((entry) => entry && entry.kind === 'person' && entry.id === credential.id);
      const linkedIds = own && Array.isArray(own.addressIds) ? own.addressIds : (credential.addressIds || []);
      const byId = new Map(addresses.map((entry) => [entry.id.toLowerCase(), entry]));
      const linked = linkedIds.map((id) => byId.get(String(id).toLowerCase())).filter(Boolean);
      const others = addresses.filter((entry) => !linked.includes(entry));
      const section = (key) => {
        const item = document.createElement('li');
        item.className = 'address-picker-section';
        item.textContent = i18n.t(key);
        listEl.appendChild(item);
      };
      const option = (address) => {
        const item = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary address-picker-option';
        button.textContent = address.username ? address.title + ' · ' + address.username : address.title;
        button.addEventListener('click', (event) => {
          if (event.isTrusted) beginAddressFill(credential, address.id);
        });
        item.appendChild(button);
        listEl.appendChild(item);
      };
      if (linked.length) section('panelLinkedAddresses');
      linked.forEach(option);
      if (others.length) section('panelOtherAddresses');
      others.forEach(option);
      if (!addresses.length) section('panelNoAddresses');
      const item = document.createElement('li');
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'btn-secondary address-fill-back';
      back.textContent = i18n.t('addressBack');
      back.addEventListener('click', () => selectCategory('addresses'));
      item.appendChild(back);
      listEl.appendChild(item);
    });
  }

  function rowCopyButton(label, title, read, code = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row-copy';
    button.title = label;
    button.setAttribute('aria-label', [label, title].filter(Boolean).join(': '));
    button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">'
      + (code ? '<circle cx="8" cy="8" r="5.5"/><path d="M8 4.5V8l2.5 1.5"/>'
        : '<rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.5"/><path d="M10.75 5V3.75A1.5 1.5 0 0 0 9.25 2.25h-5.5a1.5 1.5 0 0 0-1.5 1.5v5.5a1.5 1.5 0 0 0 1.5 1.5H5"/>')
      + '</svg>';
    button.addEventListener('click', async event => {
      event.stopPropagation();
      if (!event.isTrusted) return;
      try {
        const value = await read();
        if (!value) throw new Error('Nothing to copy');
        await navigator.clipboard.writeText(value);
        copyStatus.textContent = i18n.t('copied');
      } catch {
        copyStatus.textContent = i18n.t('copyFailed');
      }
    });
    return button;
  }

  renderCredentials = function (credentials, url, options) {
    listOwnedByTotpPicker = false;
    copyStatus.textContent = '';
    const openSavedUrl = !!(options && options.openSavedUrl);
    listEl.innerHTML = '';
    credentials.forEach((credential) => {
      const item = document.createElement('li');
      item.className = 'credential-row entry-row' + (options && options.identifierOffer ? ' credential-row-unsaved' : '');

      item.appendChild(buildLetterAvatarElement(credential.title));

      const textCol = document.createElement('div');
      textCol.className = 'credential-text';

      const heading = document.createElement('div');
      heading.className = 'credential-heading';
      const title = document.createElement('div');
      title.className = 'credential-title';
      title.textContent = credential.title;
      title.title = credential.title;
      heading.appendChild(title);

      const indicators = document.createElement('span');
      indicators.className = 'credential-indicators';
      const mark = providerMark(credential.signInProvider);
      if (mark) {
        mark.title = mark.getAttribute('aria-label');
        mark.style.backgroundColor = '';
        if (credential.signInProvider === 'passkey') mark.innerHTML = PASSKEY_GLYPH;
        indicators.appendChild(mark);
      }
      if (credential.hasPasskey && credential.signInProvider !== 'passkey') {
        const badge = buildPasskeyBadgeElement();
        badge.innerHTML = PASSKEY_GLYPH;
        badge.title = i18n.t('passkeyBadge');
        badge.setAttribute('role', 'img');
        badge.setAttribute('aria-label', badge.title);
        indicators.appendChild(badge);
      }
      if (indicators.children.length) heading.appendChild(indicators);
      textCol.appendChild(heading);

      const subline = document.createElement('div');
      subline.className = 'credential-subline';
      if (credential.username) {
        const username = document.createElement('div');
        username.className = 'credential-username';
        username.textContent = credential.username;
        username.title = credential.username;
        subline.appendChild(username);
      }

      item.appendChild(textCol);

      const identity = credential.entryType === 'Address' || credential.entryType === 'Person';
      const activate = (event) => {
        if (identity) {
          if (event.isTrusted) beginAddressFill(credential);
        } else if (openSavedUrl) {
          openSavedEntry(credential, !!options.passkeyOnly);
        } else {
          chrome.runtime.sendMessage({
            type: 'fillCredential', id: credential.id, url, popupTabId: currentTabId,
            ...(currentDocumentId && { popupDocumentId: currentDocumentId }),
          }, () => window.close());
        }
      };
      const totpUrl = openSavedUrl ? credential.url : url;
      const hasCode = shouldShowTotpCircle(credential.hasTotp) && isSiteUrl(totpUrl);
      const actions = document.createElement('div');
      actions.className = 'credential-actions';
      const canActivate = identity || !openSavedUrl || isSiteUrl(credential.url);
      if (canActivate) {
        const action = document.createElement('button');
        const label = identity || !openSavedUrl ? i18n.t('fill')
          : options.passkeyOnly ? i18n.t('openSite') : i18n.t('openAndFill');
        action.type = 'button';
        action.className = 'btn-primary row-primary';
        action.textContent = label;
        action.setAttribute('aria-label', identity
          ? i18n.t(credential.entryType === 'Person' ? 'personFillAria' : 'addressFillAria', credential.title)
          : [label, credential.title, credential.username].filter(Boolean).join(': '));
        action.addEventListener('click', event => {
          event.stopPropagation();
          activate(event);
        });
        actions.appendChild(action);
        item.className += ' has-row-action';
      }
      item.addEventListener('click', activate);

      if (credential.entryType === 'Person') {
        // A person row can fill with another address than the default.
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'person-address-picker';
        more.textContent = i18n.t('panelChooseAddress');
        more.setAttribute('aria-label', i18n.t('panelChooseAddressFor', credential.title));
        more.addEventListener('click', (event) => {
          event.stopPropagation();
          if (event.isTrusted) beginAddressPicker(credential);
        });
        actions.appendChild(more);
      }

      if ((!credential.entryType || credential.entryType === 'Login') && credential.username) {
        actions.appendChild(rowCopyButton(i18n.t('copyUsername'), credential.title, () => credential.username));
      }
      if (hasCode) {
        actions.appendChild(rowCopyButton(i18n.t('copyVerificationCode'), credential.title, async () => {
          const response = await sendPopupMessage({ type: 'getTotp', id: credential.id, url: totpUrl });
          return response?.type === 'totp' ? response.code : '';
        }, true));
      }
      if (actions.children.length) item.appendChild(actions);

      if (hasCode) subline.appendChild(buildTotpCircleElement(credential, totpUrl));
      if (subline.children.length) textCol.appendChild(subline);
      listEl.appendChild(item);
    });
  };

  function startPairingFlow(replacing = false) {
    hidePairingPanel();
    chrome.runtime.sendMessage({ type: 'startPairing' }, (response) => {
      void chrome.runtime.lastError;
      if (response?.type === 'pairingStarted') {
        revealCodeEntry();
        if (replacing) setPairingError(i18n.t('pairingNewCodeRequested'));
      } else {
        setPairingError(i18n.t(pairingStartErrorKey(response)));
      }
    });
  }

  function submitPairingCode() {
    if (codeEntry.hidden || submitCodeBtn.disabled) return;
    submitCodeBtn.disabled = true;
    setPairingError('');
    const code = normalizePairingCode(codeInput.value);
    chrome.runtime.sendMessage({ type: 'completePairing', code }, (completeResp) => {
      submitCodeBtn.disabled = false;
      if (completeResp && completeResp.type === 'paired') {
        clearPairingStartedAt(() => {
          hidePairingPanel();
          reloadCurrentContext();
        });
        return;
      }
      if (completeResp && completeResp.type === 'error' && completeResp.message === 'invalid_code') {
        const replaceChallenge = reusedPairingChallenge;
        if (replaceChallenge) {
          reusedPairingChallenge = false;
          hidePairingPanel();
        }
        clearPairingStartedAt(() => {
          if (replaceChallenge) startPairingFlow(true);
          else setPairingError(i18n.t('pairingInvalidCode'));
        });
        return;
      }
      setPairingError(i18n.t('pairingCompleteFailed'));
    });
  }

  submitCodeBtn.addEventListener('click', submitPairingCode);
  codeInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !codeEntry.hidden) submitPairingCode();
  });

  // Lets a fill follow this document when the page rewrites its URL while the popup is open.
  async function rememberDocument(tabId, url) {
    if (tabId === null || !chrome.webNavigation?.getFrame) return;
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
    if (frame?.url === url && tabId === currentTabId && url === currentTabUrl) currentDocumentId = frame.documentId;
  }

  function loadForActiveTab(tab) {
    currentTabUrl = tab && isSiteUrl(tab.url) ? tab.url : null;
    currentTabId = Number.isInteger(tab?.id) && popupUrlMatch.isHttpsAddressPage(currentTabUrl) ? tab.id : null;
    currentDocumentId = null;
    void rememberDocument(currentTabId, currentTabUrl);
    hostedCardCandidate = false;
    hostedCardOpen.hidden = true;
    void refreshHostedCardAction();
    buildCategoryMenu();
    if (currentTabUrl) {
      requestPageTotpCandidate(tab.id);
      requestPageNewPasswordField(tab.id);
      requestPageIdentifier(tab.id);
      selectCategory('thisSite');
      return;
    }
    selectCategory('favorites');
  }

  function setReveal(revealed) {
    unlockPassword.type = revealed ? 'text' : 'password';
    unlockRevealBtn.setAttribute('aria-pressed', String(revealed));
    unlockRevealBtn.setAttribute('aria-label', revealed ? i18n.t('hidePassword') : i18n.t('showPassword'));
  }

  function setUnlockError(text) {
    unlockErrorEl.textContent = text;
    unlockErrorEl.hidden = !text;
  }

  function updateUnlockButtons() {
    unlockSubmitBtn.disabled = unlockBusy || retryDeadline !== 0 || !unlockPassword.value;
    unlockDeviceBtn.disabled = unlockBusy || touch.inFlight;
    touchIdBtn.disabled = unlockBusy || touch.inFlight;
    tryTouchIdBtn.disabled = unlockBusy || touch.inFlight;
  }

  function setTouchIdError(text) {
    touchIdErrorEl.textContent = text;
    touchIdErrorEl.hidden = !text;
  }

  /** The Touch ID view or the password form, by the Touch ID first state of the locked panel. */
  function renderUnlockMethod() {
    const showTouchId = touch.first && touch.method === 'device' && !touch.blocked;
    const showingPassword = unlockForm.hidden && !showTouchId;
    touchIdView.hidden = !showTouchId;
    unlockForm.hidden = showTouchId;
    unlockDeviceBtn.hidden = touch.first || touch.blocked || !touch.showDevice;
    tryTouchIdBtn.hidden = !touch.first || touch.blocked;
    if (showingPassword) unlockPassword.focus?.();
  }

  function showPasswordMethod(errorText) {
    touch.method = 'password';
    renderUnlockMethod();
    if (retryDeadline === 0) setUnlockError(errorText);
  }

  function clearUnlockPanel() {
    unlockPanelRevision++;
    lockedMode = null;
    stopLockedPolling();
    clearTimeout(throttleTimer);
    clearTimeout(launchPollTimer);
    clearTimeout(launchDeadlineTimer);
    throttleTimer = null;
    launchPollTimer = null;
    launchDeadlineTimer = null;
    retryDeadline = 0;
    unlockBusy = false;
    unlockPassword.value = '';
    optionsPending = false;
    Object.assign(touch, initialTouch);
    touchIdView.hidden = true;
    tryTouchIdBtn.hidden = true;
    setTouchIdError('');
    setReveal(false);
    setUnlockError('');
    updateUnlockButtons();
  }

  function showUnlockBackoff(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    clearTimeout(throttleTimer);
    retryDeadline = Date.now() + Math.min(seconds, 900) * 1000;
    function tick() {
      const remaining = Math.ceil((retryDeadline - Date.now()) / 1000);
      if (remaining <= 0) {
        retryDeadline = 0;
        throttleTimer = null;
        setUnlockError('');
        updateUnlockButtons();
        return;
      }
      setUnlockError(i18n.t('unlockThrottled', String(remaining)));
      throttleTimer = setTimeout(tick, 1000);
    }
    tick();
    updateUnlockButtons();
  }

  presentLockedPanel = function (mode = 'locked', options = {}) {
    if (mode === lockedMode || !showPanel('locked')) return;
    // A list or sign-in reply still in flight predates the lock and must not reopen the list.
    browseRequestId += 1;
    keptSocialSignIn = null;
    hideSocialSignIn();
    clearUnlockPanel();
    lockedMode = mode;
    const model = lockedPanelModel(mode, options);
    lockedTitleEl.textContent = model.title;
    unlockForm.hidden = !model.showForm;
    unlockDeviceBtn.hidden = !model.showDevice;
    lockedHelperEl.textContent = model.helperKey ? i18n.t(model.helperKey) : '';
    lockedHelperEl.hidden = !model.helperKey;
    launchAppBtn.hidden = !model.launchAction;
    if (mode === 'locked' || mode === 'inApp') {
      startLockedPolling(() => {
        reloadCurrentContext();
        if (lockedMode === 'locked' && (touch.showDevice || touch.inFlight || touch.blocked)) {
          void refreshUnlockOptions();
        }
      });
    }
    if (!model.showForm) return;
    // Wait for the first offer to avoid flashing the password field before Touch ID.
    unlockForm.hidden = true;
    void refreshUnlockOptions(true);
  };

  function presentExplicitLock() {
    mayAutoPrompt = false;
    presentLockedPanel();
  }

  async function refreshUnlockOptions(initial = false) {
    if (optionsPending || unlockBusy) return;
    const revision = unlockPanelRevision;
    const action = unlockActionRevision;
    optionsPending = true;
    const response = await sendPopupMessage({ type: 'getUnlockOptions' });
    if (revision !== unlockPanelRevision) return;
    optionsPending = false;
    if (action !== unlockActionRevision) return;
    if (response?.type === 'pairingRequired') {
      handleCredentialsResponse(response, currentTabUrl);
      return;
    }
    if (!initial && response?.type !== 'unlockOptions') return;
    const options = response?.type === 'unlockOptions' ? response : {};
    const offer = lockedPanelModel('locked', options);
    const previousFailures = touch.failures;
    const wasBlocked = touch.blocked;
    touch.first = offer.touchFirst;
    touch.showDevice = offer.showDevice;
    touch.failures = Number.isInteger(options.deviceFailures) ? options.deviceFailures : 0;
    if (typeof options.deviceBlocked === 'boolean') touch.blocked = options.deviceBlocked;
    touch.inFlight = options.devicePromptInFlight === true;
    unlockDeviceBtn.textContent = offer.deviceLabelKey ? i18n.t(offer.deviceLabelKey) : '';
    if ((wasBlocked && !touch.blocked) || touch.failures < previousFailures) {
      if (retryDeadline === 0) setUnlockError('');
      setTouchIdError('');
    }

    if (touch.blocked && !wasBlocked) {
      showPasswordMethod(i18n.t('deviceUnlockUnavailable'));
    } else if (touch.failures >= DEVICE_FAILURE_LIMIT && (initial || touch.failures > previousFailures)) {
      showPasswordMethod(i18n.t('touchIdFailedThreeTimes'));
    } else {
      if (initial && !touch.first) touch.method = 'password';
      renderUnlockMethod();
    }
    if (retryDeadline === 0) showUnlockBackoff(options.retryAfterSecs);
    updateUnlockButtons();
    if (initial && mayAutoPrompt && !touchIdView.hidden) {
      mayAutoPrompt = false;
      void runDeviceUnlock(true);
    }
  }

  function reloadCurrentContext() {
    if (popupContext.kind === 'search') querySearch(popupContext.query);
    else if (popupContext.kind === 'site') queryCredentials(popupContext.url);
    else queryCategory(popupContext.category || 'favorites');
  }

  function handleUnlockResponse(response) {
    switch (response?.type) {
      case 'unlocked':
      case 'unlockNotNeeded':
        reloadCurrentContext();
        break;
      case 'wrongPassword':
        setUnlockError(i18n.t('unlockWrongPassword'));
        unlockPassword.focus?.();
        break;
      case 'unlockThrottled':
        showUnlockBackoff(response.retryAfterSecs);
        break;
      case 'unlockInApp':
        presentLockedPanel('inApp');
        break;
      case 'pairingRequired':
        handleCredentialsResponse(response, currentTabUrl);
        break;
      case 'unlockCancelled':
        break;
      case 'deviceNotRecognized':
        touch.failures = Number.isInteger(response.deviceFailures)
          ? response.deviceFailures : touch.failures + 1;
        if (touch.first && touch.failures >= DEVICE_FAILURE_LIMIT) {
          showPasswordMethod(i18n.t('touchIdFailedThreeTimes'));
        } else if (!touchIdView.hidden) {
          setTouchIdError(i18n.t('deviceNotRecognized'));
        } else {
          setUnlockError(i18n.t('deviceNotRecognized'));
        }
        break;
      case 'deviceUnlockUnavailable':
        // Also a lockout: Touch ID stays out for the rest of the lock spell.
        unlockDeviceBtn.hidden = true;
        touch.blocked = true;
        if (touch.first) showPasswordMethod(i18n.t('deviceUnlockUnavailable'));
        else setUnlockError(i18n.t('deviceUnlockUnavailable'));
        break;
      default:
        if (!touchIdView.hidden) setTouchIdError(i18n.t('unlockFailed'));
        else setUnlockError(i18n.t('unlockFailed'));
    }
  }

  async function runUnlock(message) {
    const revision = unlockPanelRevision;
    unlockActionRevision++;
    unlockBusy = true;
    updateUnlockButtons();
    const response = await sendPopupMessage(message);
    if (revision !== unlockPanelRevision) return;
    unlockBusy = false;
    updateUnlockButtons();
    handleUnlockResponse(response);
  }

  submitUnlockPassword = function () {
    if (lockedMode !== 'locked' || unlockSubmitBtn.disabled || !unlockPassword.value) return;
    const password = unlockPassword.value;
    unlockPassword.value = '';
    setReveal(false);
    setUnlockError('');
    return runUnlock({ type: 'unlockWithPassword', password });
  };

  /** One device prompt; `automatic` when the popup starts it by itself on opening. */
  function runDeviceUnlock(automatic) {
    if (lockedMode !== 'locked' || unlockBusy || (!automatic && touch.inFlight)) return;
    setTouchIdError('');
    return runUnlock(automatic ? { type: 'unlockWithDevice', automatic: true } : { type: 'unlockWithDevice' });
  }

  unlockWithDevice = function () {
    if (touch.first ? touch.blocked : unlockDeviceBtn.hidden || unlockDeviceBtn.disabled) return;
    return runDeviceUnlock(false);
  };

  unlockPassword.addEventListener('input', updateUnlockButtons);
  unlockForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitUnlockPassword();
  });
  unlockRevealBtn.addEventListener('click', () => setReveal(unlockPassword.type === 'password'));
  unlockDeviceBtn.addEventListener('click', () => { void unlockWithDevice(); });
  touchIdBtn.addEventListener('click', () => { void unlockWithDevice(); });
  // "Use password": the form without an error line, and no prompt until a press or a reopening.
  usePasswordBtn.addEventListener('click', () => {
    setTouchIdError('');
    showPasswordMethod('');
  });
  // "Try Touch ID again": back to the Touch ID view with one prompt.
  tryTouchIdBtn.addEventListener('click', () => {
    if (!touch.first || touch.blocked || tryTouchIdBtn.disabled) return;
    touch.method = 'device';
    if (retryDeadline === 0) setUnlockError('');
    renderUnlockMethod();
    void runDeviceUnlock(false);
  });
  launchAppBtn.addEventListener('click', () => {
    if (lockedMode === 'inApp') void sendPopupMessage({ type: 'openApp' });
    else if (lockedMode === 'notRunning') void startLaunchFlow();
  });

  startLaunchFlow = async function () {
    if (lockedMode === 'starting') return;
    presentLockedPanel('starting');
    if (lockedMode !== 'starting') return;
    launchTried = true;
    const revision = unlockPanelRevision;
    const response = await sendPopupMessage({ type: 'launchApp' });
    if (revision !== unlockPanelRevision) return;
    if (isHostMissing(response)) {
      presentLockedPanel('hostMissing');
      return;
    }
    if (classifyLaunchResponse(response) !== 'started') {
      presentLockedPanel('notRunning', { launchFailed: true });
      return;
    }

    const launchFailed = () => presentLockedPanel('notRunning', { launchFailed: true });
    launchDeadlineTimer = setTimeout(launchFailed, LAUNCH_POLL_INTERVAL_MS * LAUNCH_POLL_MAX_ATTEMPTS);
    async function poll(attempt) {
      const result = await sendPopupMessage(browseMessage());
      if (revision !== unlockPanelRevision) return;
      if (!isAppConnectionError(result)) {
        handleCredentialsResponse(result, popupContext.kind === 'site' ? popupContext.url : null);
        if (lockedMode === 'starting') launchFailed();
      } else if (attempt < LAUNCH_POLL_MAX_ATTEMPTS) {
        launchPollTimer = setTimeout(() => { void poll(attempt + 1); }, LAUNCH_POLL_INTERVAL_MS);
      } else {
        launchFailed();
      }
    }
    void poll(1);
  };

  function handleCredentialsResponse(response, url) {
    const kept = keptSocialSignIn;
    keptSocialSignIn = null;
    if (pendingPasskeyOwnsPopup || promptOwnsPopup) return;
    const kind = bridgeStatus.classifyGetCredentialsResponse(response);
    matchedSiteCredentials = kind === 'credentialList' && popupContext.kind === 'site'
      ? response.credentials : [];
    renderPasskeyProxyStatus();
    if (kind === 'error') {
      hidePairingPanel();
      if (isHostMissing(response)) presentLockedPanel('hostMissing');
      else if (!launchTried && isAppConnectionError(response)) void startLaunchFlow();
      else if (lockedMode !== 'starting') presentLockedPanel('notRunning', { launchFailed: launchTried });
      return;
    }
    if (kind === 'locked') {
      if (lockedMode !== 'inApp') presentLockedPanel();
      return;
    }
    if (kind === 'pairingRequired') {
      showPairingPanel();
      return;
    }
    if (kind === 'credentialList') {
      const credentials = popupUrlMatch.isHttpsAddressPage(currentTabUrl)
        ? response.credentials
        : response.credentials.filter((entry) => entry.entryType !== 'Address' && entry.entryType !== 'Person');
      const browsing = popupContext.kind !== 'site';
      browseScope.textContent = browsing ? i18n.t('scopeWholeVault') : new URL(popupContext.url).host;
      listHeaderEl.textContent = '';
      listHeaderEl.hidden = true;
      emptyTitleEl.textContent = emptyTitleForContext();
      if (credentials.length === 0) {
        listEl.innerHTML = '';
        showPanel('empty');
        emptyAddLogin.hidden = popupContext.kind === 'search'
          || (browsing && !['all', 'favorites', 'logins'].includes(popupContext.category));
        hideIdentifierOffer();
        if (!browsing) paintSocialSignIn(popupContext.url, credentials, kept);
        return;
      }
      showPanel('credential-list');
      const passkeyOnly = browsing && popupContext.kind === 'category' && popupContext.category === 'passkeys';
      const identifierOffer = browsing ? null : pageIdentifier.unsavedPageIdentifier(currentPageIdentifier, credentials);
      renderCredentials(credentials, url, browsing ? { openSavedUrl: true, passkeyOnly } : { identifierOffer: identifierOffer });
      if (identifierOffer) paintIdentifierOffer(identifierOffer);
      else hideIdentifierOffer();
      if (!browsing) paintSocialSignIn(popupContext.url, credentials, kept);
      const hint = document.getElementById('site-passkey-hint');
      if (hint) {
        hint.hidden = !passkeyOnly && (browsing || !credentials.some((entry) => entry.hasPasskey));
        hint.textContent = passkeyOnly ? i18n.t('openSiteHint') : '';
        if (!passkeyOnly) hint.hidden = true;
      }
    }
  }

  function providerMark(provider) {
    if (popupSocialSignIn.isCredentialMethod(provider)) {
      return popupSocialSignIn.buildProviderMark(document, provider,
        i18n.t(provider === 'passkey' ? 'passkeyBadge' : 'password'));
    }
    if (!popupSocialSignIn.isProvider(provider)) return null;
    return popupSocialSignIn.buildProviderMark(document, provider,
      i18n.t('socialSignInProviderMark', popupSocialSignIn.PROVIDER_NAMES[provider]));
  }

  function hideSocialSignIn() {
    socialRow.hidden = true;
    socialPicker.hidden = true;
    socialChoices.textContent = '';
    socialActions.hidden = true;
    socialError.hidden = true;
    for (const button of [rememberSignIn, dismissSignIn, neverAskSignIn]) button.onclick = null;
  }

  function paintSocialSignIn(url, credentials, kept = null) {
    const host = popupSocialSignIn.httpsHost(url);
    if (!host) return;
    const requestId = browseRequestId;
    const stillOnSite = () => requestId === browseRequestId && popupContext.kind === 'site'
      && popupContext.url === url && !pendingPasskeyOwnsPopup && !promptOwnsPopup
      && (!emptyPanel.hidden || (!listPanel.hidden && !listOwnedByTotpPicker));

    function render(response) {
      hideSocialSignIn();
      if (response?.type !== 'socialSignIn' || response.enabled !== true) return;
      const pending = response.unconfirmed;
      const observation = pending?.host === host && popupSocialSignIn.isProvider(pending.provider) ? pending : null;
      const provider = observation?.provider ?? response.provider;
      const mark = providerMark(provider);
      if (!mark) return;
      socialMark.textContent = '';
      socialMark.appendChild(mark);
      socialText.textContent = popupSocialSignIn.isCredentialMethod(provider)
        ? i18n.t(provider === 'passkey' ? 'socialSignInLastTimePasskey' : 'socialSignInLastTimePassword')
        : i18n.t('socialSignInPopupRow', popupSocialSignIn.PROVIDER_NAMES[provider]);
      socialRow.hidden = false;
      if (observation) showSocialSignInActions(observation, response, render, stillOnSite, url, credentials);
    }

    // Repaint the header kept across a reload at once; the lookup below then refreshes it.
    if (kept?.url === url && stillOnSite()) render(kept.response);
    void sendPopupMessage({ type: 'getSocialSignIn', url }).then((response) => {
      if (stillOnSite()) render(response);
    });
  }

  function showSocialSignInActions(observation, fallback, render, stillOnSite, url, credentials) {
    const buttons = [rememberSignIn, dismissSignIn, neverAskSignIn];
    const logins = credentials.filter((entry) => entry.entryType === 'Login');
    const choices = [];
    let submitting = false;
    socialActions.hidden = false;
    socialPicker.disabled = false;
    for (const button of buttons) button.disabled = false;

    async function submit(action, entryId) {
      submitting = true;
      for (const button of buttons) button.disabled = true;
      socialPicker.disabled = true;
      socialError.hidden = true;
      const message = { type: 'actOnSocialSignIn', pageUrl: url, observation, action };
      if (entryId !== undefined) message.entryId = entryId;
      const response = await sendPopupMessage(message);
      // The next repaint re-enables the controls when the popup context changes.
      if (!stillOnSite() || socialRow.hidden) return;
      submitting = false;
      for (const button of buttons) button.disabled = false;
      socialPicker.disabled = false;

      if (response?.type === 'queued') {
        presentLockedPanel();
      } else if (response?.type === 'ok' && action !== 'confirm') {
        const { unconfirmed, ...confirmed } = fallback;
        render(confirmed);
      } else if (response?.type === 'socialSignIn' && response.enabled === false) {
        render(response);
      } else if (response?.type === 'socialSignIn' && action === 'confirm'
        && response.provider === observation.provider && response.host === observation.host) {
        render(response);
        // Reload the list so the credential rows show the saved provider mark too, keeping the
        // confirmed header visible until the refreshed lookup replaces it.
        const { unconfirmed, ...saved } = response;
        keptSocialSignIn = { url, response: saved };
        reloadCurrentContext();
      } else {
        socialError.textContent = i18n.t('socialSignInActionFailed');
        socialError.hidden = false;
      }
    }

    function showPicker() {
      for (const login of logins) {
        const label = document.createElement('label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'social-sign-in-login';
        const title = document.createElement('span');
        title.textContent = login.username ? login.title + ' (' + login.username + ')' : login.title;
        label.appendChild(radio);
        label.appendChild(title);
        socialChoices.appendChild(label);
        choices.push({ radio, entryId: login.id });
        radio.addEventListener('change', () => { rememberSignIn.disabled = !radio.checked; });
      }
      socialPicker.hidden = false;
      rememberSignIn.disabled = true;
      choices[0].radio.focus();
    }

    const canAct = (event) => event.isTrusted && !submitting && !socialRow.hidden && stillOnSite();
    rememberSignIn.onclick = (event) => {
      if (!canAct(event)) return;
      if (logins.length <= 1) void submit('confirm');
      else if (socialPicker.hidden) showPicker();
      else {
        const chosen = choices.find(({ radio }) => radio.checked);
        if (chosen) void submit('confirm', chosen.entryId);
      }
    };
    dismissSignIn.onclick = (event) => { if (canAct(event)) void submit('dismiss'); };
    neverAskSignIn.onclick = (event) => { if (canAct(event)) void submit('never'); };
  }

  function emptyTitleForContext() {
    if (popupContext.kind === 'search') return NO_SEARCH_RESULTS_TEXT;
    if (popupContext.kind === 'site') return EMPTY_LIST_TITLE_TEXT;
    if (popupContext.category === 'favorites') return NO_FAVORITES_TEXT;
    if (popupContext.category === 'addresses') return i18n.t('noAddressesHint');
    return NO_ITEMS_TEXT;
  }

  function browseMessage() {
    if (popupContext.kind === 'search') return { type: 'searchEntries', query: popupContext.query };
    if (popupContext.kind === 'site') return { type: 'getCredentials', url: popupContext.url };
    return { type: 'listEntries', category: popupContext.category || 'favorites' };
  }

  function sendBrowse(message, url) {
    const requestId = ++browseRequestId;
    const keepSocial = message.type === 'getCredentials' && keptSocialSignIn?.url === url;
    if (!keepSocial) {
      keptSocialSignIn = null;
      hideSocialSignIn();
    }
    matchedSiteCredentials = [];
    renderPasskeyProxyStatus();
    chrome.runtime.sendMessage(message, (response) => {
      void chrome.runtime.lastError;
      if (requestId !== browseRequestId) return;
      handleCredentialsResponse(response, url);
    });
  }

  function queryCredentials(url) {
    popupContext = { kind: 'site', url };
    currentTabUrl = url;
    sendBrowse({ type: 'getCredentials', url }, url);
  }

  function queryCategory(category) {
    popupContext = { kind: 'category', category };
    if (category === 'addresses') {
      // People first, then the addresses no person links (background identityList).
      const requestId = ++browseRequestId;
      keptSocialSignIn = null;
      hideSocialSignIn();
      matchedSiteCredentials = [];
      renderPasskeyProxyStatus();
      chrome.runtime.sendMessage({ type: 'getIdentityList' }, (response) => {
        void chrome.runtime.lastError;
        if (requestId !== browseRequestId) return;
        handleCredentialsResponse(identityListAsCredentials(response), null);
      });
      return;
    }
    sendBrowse({ type: 'listEntries', category }, null);
  }

  function querySearch(query) {
    popupContext = { kind: 'search', query, category: selectedCategory };
    categoryBtn.textContent = i18n.t('categoryFilter') + ' ▾';
    buildCategoryMenu(null);
    sendBrowse({ type: 'searchEntries', query }, null);
  }

  function buildCategoryMenu(chosen = selectedCategory) {
    categoryMenu.innerHTML = '';
    BROWSER_CATEGORIES.forEach((category) => {
      if (category.id === 'thisSite' && !isSiteUrl(currentTabUrl)) return;
      if (category.id === 'addresses' && !popupUrlMatch.isHttpsAddressPage(currentTabUrl)) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'category-option';
      button.textContent = (category.id === chosen ? '✓ ' : '') + category.title;
      button.addEventListener('click', () => {
        selectCategory(category.id);
        categoryBtn.focus?.();
      });
      categoryMenu.appendChild(button);
    });
  }

  function selectCategory(categoryId, options) {
    selectedCategory = categoryId;
    categoryBtn.textContent = categoryTitle(categoryId) + ' ▾';
    closeCategoryMenu();
    if (!options || options.keepSearch !== true) vaultSearch.value = '';
    buildCategoryMenu();
    if (categoryId === 'thisSite' && isSiteUrl(currentTabUrl)) queryCredentials(currentTabUrl);
    else queryCategory(categoryId === 'thisSite' ? 'favorites' : categoryId);
  }

  function openCenteredExtensionWindow(relativeUrl, width, height) {
    if (!chrome.windows || typeof chrome.windows.create !== 'function' || !chrome.runtime || typeof chrome.runtime.getURL !== 'function') {
      return;
    }
    const screen = window.screen || {};
    const availWidth = screen.availWidth || width;
    const availHeight = screen.availHeight || height;
    chrome.windows.create({
      url: chrome.runtime.getURL(relativeUrl),
      type: 'popup',
      width: width,
      height: height,
      left: Math.round((screen.availLeft || 0) + Math.max(0, (availWidth - width) / 2)),
      top: Math.round((screen.availTop || 0) + Math.max(0, (availHeight - height) / 2)),
      focused: true
    }, () => {
      if (!chrome.runtime.lastError) window.close();
    });
  }

  function buildAddEntryMenu() {
    addEntryMenu.innerHTML = '';
    addEntryItems = [];
    const icons = {
      Login: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M14.2 3.2a6.3 6.3 0 0 0-5.9 8.3L3.2 16.6V21h4.2l1.3-1.3v-2.2h2.2l1.2-1.2a6.3 6.3 0 1 0 2.1-13.1zm1.5 5.1a1.35 1.35 0 1 1 0 2.7 1.35 1.35 0 0 1 0-2.7z"/></svg>',
      Card: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="2.2" y="5" width="19.6" height="14" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M2.2 9.6h19.6" stroke="currentColor" stroke-width="1.8"/></svg>',
      Notes: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M6.4 3.2h7.6l4.8 4.8v12.2a.6.6 0 0 1-.6.6H6.4a.6.6 0 0 1-.6-.6V3.8a.6.6 0 0 1 .6-.6z"/><path d="M13.6 3.6v4.8h4.8M8.8 13h6.4M8.8 16.4h4.2"/></svg>',
      Address: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M12 21s6.75-6 6.75-11.25a6.75 6.75 0 0 0-13.5 0C5.25 15 12 21 12 21z"/><circle cx="12" cy="9.75" r="2.25"/></svg>',
      Files: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M18.75 11.25l-7.5 7.5a4.5 4.5 0 0 1-6.36-6.36l8.25-8.25a3 3 0 0 1 4.24 4.24L9 16.8a1.5 1.5 0 0 1-2.12-2.12l7.05-7.05"/></svg>',
      Totp: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><circle cx="12" cy="13" r="7.8"/><path d="M12 9v4l2.6 1.6M9.6 2.6h4.8"/></svg>'
    };
    // Login, card and note open the extension's own create window; an address and a files item
    // (which needs the app's file dialog) open in MyPass, straight into its editor.
    [
      { type: 'Login', title: i18n.t('newLogin'), iconClass: 'add-entry-icon-login' },
      { type: 'Card', title: i18n.t('newCard'), iconClass: 'add-entry-icon-card' },
      { type: 'Notes', title: i18n.t('newNote'), iconClass: 'add-entry-icon-note' },
      { type: 'Address', title: i18n.t('newAddress'), iconClass: 'add-entry-icon-address', inApp: true },
      { type: 'Files', title: i18n.t('newFile'), iconClass: 'add-entry-icon-files', inApp: true },
      // The paste field for an authenticator URL or key stays hidden until a page shows a real
      // setup key; this row opens it on demand for a site whose key the scan did not find.
      { type: 'Totp', title: i18n.t('newTotp'), iconClass: 'add-entry-icon-totp', local: openTotpPaste }
    ].forEach((choice) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mp-menu-item';
      button.setAttribute('role', 'menuitem');
      button.setAttribute('tabindex', '-1');
      const icon = document.createElement('span');
      icon.className = 'add-entry-icon ' + choice.iconClass;
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = icons[choice.type];
      const label = document.createElement('span');
      label.className = 'mp-menu-label';
      label.textContent = choice.title;
      button.appendChild(icon);
      button.appendChild(label);
      button.addEventListener('click', () => {
        if (choice.local) choice.local();
        else if (choice.inApp) openNewEntryInApp(choice.type);
        else openAddEntry(choice.type);
      });
      addEntryMenu.appendChild(button);
      addEntryItems.push(button);
    });
  }

  function openTotpPaste() {
    closeHeaderMenus();
    addTotpErrorEl.hidden = true;
    addTotpSection.hidden = false;
    totpPasteInput.focus?.();
  }

  function openAddEntry(entryType) {
    closeHeaderMenus();
    const params = new URLSearchParams({ type: entryType });
    if (entryType === 'Login' && isSiteUrl(currentTabUrl)) params.set('url', currentTabUrl);
    const height = entryType === 'Notes' ? 640 : entryType === 'Card' ? 680 : 760;
    openCenteredExtensionWindow('create.html?' + params.toString(), 520, height);
  }

  // Asks MyPass to come forward with a new entry of `entryType` in its editor. A locked app shows
  // its unlock screen and opens the editor after the unlock. The popup closes once the app took
  // the request; otherwise the failure is shown under the header, and an app that is not running
  // gets the locked panel with its Launch button.
  function openNewEntryInApp(entryType) {
    closeHeaderMenus();
    lockErrorEl.hidden = true;
    void sendPopupMessage({ type: 'openApp', newEntry: entryType }).then((response) => {
      if (response?.type === 'ok') {
        window.close?.();
        return;
      }
      if (isHostMissing(response)) {
        presentLockedPanel('hostMissing');
        return;
      }
      if (isAppConnectionError(response)) {
        presentLockedPanel('notRunning');
        return;
      }
      showMenuFeedback(response?.type === 'pairingRequired' ? i18n.t('connectBrowserFirst') : i18n.t('openAppFailed'));
    });
  }

  function openGenerator() {
    closeCategoryMenu();
    closeHeaderMenus();
    const params = new URLSearchParams({ purpose: 'autofill' });
    if (isSiteUrl(currentTabUrl)) params.set('url', currentTabUrl);
    openCenteredExtensionWindow('generator.html?' + params.toString(), 420, 640);
  }

  renderTotpPicker = function (credentials, url, otpauthOrSecret) {
    // The picker owns the list now: a pending browse reply (e.g. the reload after Remember)
    // must not replace it with ordinary login rows, and its kept header is dropped.
    browseRequestId += 1;
    keptSocialSignIn = null;
    listOwnedByTotpPicker = true;
    hideIdentifierOffer();
    showPanel('credential-list');
    browseScope.textContent = i18n.t('categoryThisSite');
    listEl.innerHTML = '';
    credentials.forEach((credential) => {
      const item = document.createElement('li');
      item.className = 'credential-row';
      item.appendChild(buildLetterAvatarElement(credential.title));

      const textCol = document.createElement('div');
      textCol.className = 'credential-text';
      const title = document.createElement('div');
      title.className = 'credential-title';
      title.textContent = credential.title;
      textCol.appendChild(title);
      item.appendChild(textCol);

      if (credential.hasTotp) {
        const badge = document.createElement('span');
        badge.className = 'totp-badge';
        badge.textContent = '2FA';
        item.appendChild(badge);
      }

      const choose = document.createElement('button');
      choose.type = 'button';
      choose.className = 'btn-primary';
      choose.textContent = i18n.t('select');
      choose.setAttribute('aria-label', credential.title);
      item.appendChild(choose);
      item.addEventListener('click', () => {
        chrome.runtime.sendMessage(
          { type: 'proposeSaveTotp', url, otpauthOrSecret, entryId: credential.id },
          (response) => {
            addTotpErrorEl.hidden = false;
            addTotpErrorEl.textContent = describeSaveProposalOutcome(response);
          }
        );
      });
      listEl.appendChild(item);
    });
  };

  routeTotpCandidate = function (url, otpauthOrSecret, credentials) {
    const reportOutcome = (response) => {
      addTotpErrorEl.hidden = false;
      addTotpErrorEl.textContent = describeSaveProposalOutcome(response);
    };
    if (credentials.length === 0) {
      chrome.runtime.sendMessage({ type: 'proposeSaveTotp', url, otpauthOrSecret }, reportOutcome);
    } else if (credentials.length === 1) {
      chrome.runtime.sendMessage({ type: 'proposeSaveTotp', url, otpauthOrSecret, entryId: credentials[0].id }, reportOutcome);
    } else {
      renderTotpPicker(credentials, url, otpauthOrSecret);
    }
  };

  handleAddTotpClick = function (activeTabUrl) {
    const raw = totpPasteInput.value;
    const validation = validateTotpPasteInput(raw);
    if (!validation.valid) {
      addTotpErrorEl.textContent = i18n.t('totpInvalid');
      addTotpErrorEl.hidden = false;
      return;
    }
    addTotpErrorEl.hidden = true;
    // A search, category change or other browse started before this reply owns the list:
    // a late reply then must not open the picker over it.
    const requestId = browseRequestId;
    chrome.runtime.sendMessage({ type: 'getCredentials', url: activeTabUrl }, (response) => {
      if (requestId !== browseRequestId) return;
      // Same trust model as the password-save flow: never fire a save/picker proposal
      // unless the vault is actually unlocked and paired. A locked/pairingRequired/error
      // response must surface a status here, not silently fall through to a blind
      // proposeSaveTotp (that would happen if we treated "not credentialList" as "zero
      // matches", since routeTotpCandidate's zero-match branch sends the proposal anyway).
      const kind = bridgeStatus.classifyGetCredentialsResponse(response);
      if (kind === 'locked') {
        addTotpErrorEl.textContent = i18n.t('unlockMyPassFirst');
        addTotpErrorEl.hidden = false;
        return;
      }
      if (kind === 'pairingRequired') {
        addTotpErrorEl.textContent = i18n.t('connectToMyPassFirst');
        addTotpErrorEl.hidden = false;
        return;
      }
      if (kind !== 'credentialList') {
        addTotpErrorEl.textContent = i18n.t('couldntReachMyPass');
        addTotpErrorEl.hidden = false;
        return;
      }
      routeTotpCandidate(activeTabUrl, validation.value, response.credentials);
    });
  };

  // --- Passkey ceremony panels ---------------------------------------------------
  // The pending record lives in chrome.storage.session (written by background.js), not
  // in this popup's memory: the popup is opened fresh by chrome.action.openPopup() after
  // the ceremony has already started, and may be closed and reopened mid-ceremony.

  // The background worker exclusively owns the pending record. A delayed callback
  // for this popup may arrive after another ceremony has already reserved that record.
  // Closing the UI must never remove the next request's state.
  function showPasskeyFailure(failure) {
    passkeyPopupClaim = null;
    visiblePasskeyFailure = failure;
    pendingPasskeyOwnsPopup = true;
    const message = i18n.t(failure.kind === 'get' ? 'passkeyFailureGet' : 'passkeyFailureCreate');
    document.getElementById('passkey-failure-message').textContent = message;
    document.getElementById('passkey-failure-close-btn').onclick = () => window.close();
    showPanel('passkey-failure');
  }

  function submitPasskeyApproval(message, kind) {
    activePasskeyRequestId = message.requestId;
    renderPasskeyCeremonyPanel({ phase: 'completing', requestId: message.requestId });
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (activePasskeyRequestId !== message.requestId) return;
      if (!error && response && !response.error && response.type === (kind === 'create' ? 'passkeyCreateComplete' : 'passkeyGetComplete')) {
        window.close();
      } else {
        showPasskeyFailure({ kind, requestId: message.requestId });
      }
    });
  }

  sendPasskeyCreateConfirm = function (requestId, entryId, replace) {
    submitPasskeyApproval(createConfirmMessage(requestId, entryId, replace), 'create');
  };

  sendPasskeyGetApprove = function (requestId, entryId) {
    submitPasskeyApproval({ type: 'passkeyGetApprove', requestId, entryId }, 'get');
  };

  sendPasskeyCancel = function (requestId) {
    chrome.runtime.sendMessage(
      { type: 'passkeyCancelUI', requestId },
      () => window.close()
    );
  };

  renderPasskeyPicker = function (pending) {
    passkeyPickerListEl.innerHTML = '';
    const isCreate = pending.kind === 'create';
    (pending.matches || []).forEach((credential) => {
      const item = document.createElement('li');
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'credential-row';
      row.appendChild(buildLetterAvatarElement(credential.title));

      const textCol = document.createElement('span');
      textCol.className = 'credential-text';
      const title = document.createElement('span');
      title.className = 'credential-title';
      title.textContent = credential.title;
      textCol.appendChild(title);
      if (credential.username) {
        const username = document.createElement('span');
        username.className = 'credential-username';
        username.textContent = credential.username;
        textCol.appendChild(username);
      }
      row.appendChild(textCol);

      if (credential.hasPasskey) {
        row.appendChild(buildPasskeyBadgeElement());
      }

      row.addEventListener('click', () => {
        if (isCreate) {
          showPasskeySaveOrReplacePanel(pending, credential);
        } else {
          sendPasskeyGetApprove(pending.requestId, credential.id);
        }
      });
      item.appendChild(row);
      passkeyPickerListEl.appendChild(item);
    });
    const saveAsNew = document.getElementById('passkey-picker-as-new-btn');
    saveAsNew.hidden = !isCreate;
    saveAsNew.onclick = isCreate ? () => sendPasskeyCreateConfirm(pending.requestId, null, false) : null;
  };

  function showPasskeyPicker(pending) {
    document.getElementById('passkey-picker-summary').textContent = passkeyCeremonySummary(pending);
    renderPasskeyPicker(pending);
    const preferred = preferredMatch(pending);
    const back = document.getElementById('passkey-picker-back-btn');
    back.hidden = !preferred;
    back.onclick = preferred ? () => showPasskeySaveOrReplacePanel(pending, preferred) : null;
    document.getElementById('passkey-picker-cancel-btn').onclick = () => sendPasskeyCancel(pending.requestId);
    showPanel('passkey-picker');
  }

  function renderPasskeyDetails(prefix, pending, match) {
    document.getElementById(prefix + '-summary').textContent = match ? '' : i18n.t('passkeyNewEntryNote');
    const details = document.getElementById(prefix + '-detail');
    details.innerHTML = '';
    const rows = [
      [i18n.t('detailEntry'), match ? match.title : pending.rpId],
      [i18n.t('detailAccount'), match && match.username ? match.username : (pending.userName || i18n.t('notProvided'))],
      [i18n.t('detailWebsite'), pending.rpId || i18n.t('unknownWebsite')],
      [i18n.t('detailOrigin'), pending.originUrl || i18n.t('unknownOrigin')]
    ];
    for (const [label, value] of rows) {
      const term = document.createElement('dt');
      term.textContent = label;
      const description = document.createElement('dd');
      description.textContent = value;
      details.appendChild(term);
      details.appendChild(description);
    }
  }

  // The suggested target and a picker selection both require a separate confirmation.
  function showPasskeySaveOrReplacePanel(pending, match) {
    const isReplace = !!match?.hasPasskey;
    const panel = isReplace ? 'passkey-replace' : 'passkey-save';
    renderPasskeyDetails(panel, pending, match);
    document.getElementById(panel + '-btn').onclick =
      () => sendPasskeyCreateConfirm(pending.requestId, match?.id ?? null, isReplace);
    document.getElementById(isReplace ? 'passkey-replace-cancel-btn' : 'passkey-cancel-btn').onclick =
      () => sendPasskeyCancel(pending.requestId);
    const chooseEntry = document.getElementById(panel + '-choose-entry-btn');
    chooseEntry.hidden = (pending.matches || []).length <= 1;
    chooseEntry.onclick = () => showPasskeyPicker(pending);
    const saveAsNew = document.getElementById(panel + '-as-new-btn');
    saveAsNew.hidden = !match;
    saveAsNew.onclick = () => sendPasskeyCreateConfirm(pending.requestId, null, false);
    showPanel(panel);
  }

  renderPasskeyCeremonyPanel = function (pending) {
    if (pending) activePasskeyRequestId = pending.requestId;
    const takingOverSheet = !!pending?.sheet && !pending.terminal
      && (pending.phase === undefined || pending.phase === 'awaiting');
    if (!takingOverSheet) passkeyPopupClaim = null;
    if (takingOverSheet || (pending && (pending.phase === 'checking' || pending.phase === 'completing'))) {
      const completing = pending.phase === 'completing';
      document.getElementById('passkey-checking-title').textContent =
        i18n.t(takingOverSheet ? 'passkeyOpeningConfirmation' : completing ? 'passkeyCompleting' : 'passkeyPreparing');
      document.getElementById('passkey-checking-message').textContent =
        takingOverSheet ? '' : i18n.t(completing ? 'passkeyWaitingBrowser' : 'passkeyWaitingMyPass');
      const cancel = document.getElementById('passkey-checking-cancel-btn');
      cancel.onclick = () => sendPasskeyCancel(pending.requestId);
      cancel.disabled = takingOverSheet;
      showPanel('passkey-checking');
      // The storage listener renders approval once the worker clears the sheet binding.
      if (takingOverSheet && (passkeyPopupClaim?.requestId !== pending.requestId
        || passkeyPopupClaim?.sheetId !== pending.sheet.sheetId)) {
        const claim = { requestId: pending.requestId, sheetId: pending.sheet.sheetId };
        passkeyPopupClaim = claim;
        chrome.runtime.sendMessage({ type: 'claimPasskeyPopup', requestId: claim.requestId }, (accepted) => {
          const error = chrome.runtime.lastError;
          if (passkeyPopupClaim !== claim || (!error && accepted === true)) return;
          passkeyPopupClaim = null;
          window.close();
        });
      }
      return true;
    }
    const panel = choosePasskeyPanel(pending);
    if (!panel) return false;

    if (panel === 'passkey-picker') {
      showPasskeyPicker(pending);
      return true;
    }

    if (panel === 'passkey-use') {
      const match = pending.matches[0];
      renderPasskeyDetails('passkey-use', pending, match);
      document.getElementById('passkey-approve-btn').onclick = () => sendPasskeyGetApprove(pending.requestId, match.id);
      document.getElementById('passkey-use-cancel-btn').onclick = () => sendPasskeyCancel(pending.requestId);
      showPanel('passkey-use');
      return true;
    }

    showPasskeySaveOrReplacePanel(pending, preferredMatch(pending) || pending.matches?.[0]);
    return true;
  };

  // Returns whether a ceremony took over the popup, so the caller can skip the ordinary
  // credential-list flow entirely rather than racing it.
  rehydratePendingPasskeyCeremony = function (cb) {
    const area = getPairingStorageArea();
    if (!area || !area.get) {
      cb(false);
      return;
    }
    const revision = pendingPasskeyRevision;
    area.get([PENDING_PASSKEY_KEY, LAST_PASSKEY_FAILURE_KEY], (result) => {
      if (revision !== pendingPasskeyRevision) { cb(pendingPasskeyOwnsPopup); return; }
      const pending = result && result[PENDING_PASSKEY_KEY];
      const failure = result && result[LAST_PASSKEY_FAILURE_KEY];
      if (failure && (!pending || pending.requestId === failure.requestId)) { showPasskeyFailure(failure); cb(true); return; }
      visiblePasskeyFailure = null;
      if (!pending) {
        pendingPasskeyOwnsPopup = false;
        cb(false);
        return;
      }
      pendingPasskeyOwnsPopup = !!(pending.phase === 'checking' || pending.phase === 'completing' || choosePasskeyPanel(pending));
      cb(renderPasskeyCeremonyPanel(pending));
    });
  };

  // Only the passkey proxy status diagnostics stay in the popup; the settings that used to
  // sit beside them moved to the options page (app/app.js).
  initPasskeySettingsToggle = function () {
    if (passkeySettingsInitialized) return;
    passkeySettingsInitialized = true;
    const refreshStatus = () => {
      chrome.runtime.sendMessage({ type: 'getPasskeyProxyStatus' }, (status) => {
        void chrome.runtime.lastError;
        latestPasskeyProxyStatus = status;
        renderPasskeyProxyStatus();
      });
      chrome.runtime.sendMessage({ type: 'getBrowserManagerDiagnostics' }, (result) => {
        void chrome.runtime.lastError;
        const el = document.getElementById('browser-manager-status');
        el.textContent = browserManagerDiagnosticsText(result);
        el.hidden = !el.textContent;
      });
    };
    refreshStatus();
  };

  // Refresh immediately on popup open, including when a ceremony owns the UI.
  // Periodic alarms also wake the worker to refresh while the popup is closed.
  refreshPasskeyProxy = function () {
    chrome.runtime.sendMessage({ type: 'refreshPasskeyProxy' }, () => { void chrome.runtime.lastError; });
  };

  addTotpBtn.onclick = () => handleAddTotpClick(currentTabUrl);

  // The Add-2FA section starts hidden (popup.html) and only appears when there is an
  // actual 2FA candidate in context: detected on the current page (this function). It must
  // stay hidden on ordinary pages, chrome:// pages, and tabs with no content script.
  function hideIdentifierOffer() {
    if (identifierOfferEl) identifierOfferEl.hidden = true;
    if (identifierOfferActionsEl) identifierOfferActionsEl.innerHTML = '';
  }

  function paintIdentifierOffer(offer) {
    if (!identifierOfferEl || !offer) { hideIdentifierOffer(); return; }
    identifierOfferEl.hidden = false;
    identifierOfferTextEl.textContent = i18n.t('identifierOfferText', offer.value);
    identifierOfferActionsEl.innerHTML = '';
    matchedSiteCredentials.forEach((credential) => {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'btn-secondary';
      add.textContent = credential.title ? i18n.t('addToItem', credential.title) : i18n.t('addToUntitledItem');
      add.addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        addEntryIdentifier(credential, offer);
      });
      identifierOfferActionsEl.appendChild(add);
    });
    const create = document.createElement('button');
    create.type = 'button';
    create.className = 'btn-primary';
    create.textContent = i18n.t('newItem');
    create.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      const params = new URLSearchParams({ type: 'Login', username: offer.value });
      if (isSiteUrl(currentTabUrl)) params.set('url', currentTabUrl);
      openCenteredExtensionWindow('create.html?' + params.toString(), 520, 760);
    });
    identifierOfferActionsEl.appendChild(create);
  }

  function refreshSiteIdentifierOffer() {
    if (listOwnedByTotpPicker || popupContext.kind !== 'site' || matchedSiteCredentials.length === 0) {
      if (popupContext.kind !== 'site') hideIdentifierOffer();
      return;
    }
    const offer = pageIdentifier.unsavedPageIdentifier(currentPageIdentifier, matchedSiteCredentials);
    renderCredentials(matchedSiteCredentials, popupContext.url, { identifierOffer: offer });
    if (offer) paintIdentifierOffer(offer);
    else hideIdentifierOffer();
  }

  function addEntryIdentifier(credential, offer) {
    const buttons = Array.from(identifierOfferActionsEl.children || []);
    buttons.forEach((button) => { button.disabled = true; });
    chrome.runtime.sendMessage({
      type: 'addEntryIdentifier',
      id: credential.id,
      url: popupContext.url,
      value: offer.value,
      fieldKey: offer.fieldKey
    }, (result) => {
      void chrome.runtime.lastError;
      if (result && result.type === 'ok') {
        if (!credential.username) credential.username = offer.value;
        credential.identifiers = (credential.identifiers || []).concat([offer.value]);
        refreshSiteIdentifierOffer();
        return;
      }
      identifierOfferTextEl.textContent = (result && result.message)
        ? result.message
        : i18n.t('identifierAddFailed');
      buttons.forEach((button) => { button.disabled = false; });
    });
  }

  requestPageIdentifier = function (tabId) {
    if (typeof tabId !== 'number' || !chrome.tabs || typeof chrome.tabs.sendMessage !== 'function') return;
    const requestId = ++identifierRequestId;
    chrome.tabs.sendMessage(tabId, { type: 'queryPageIdentifier' }, (resp) => {
      const lastError = chrome.runtime.lastError;
      if (requestId !== identifierRequestId) return;
      currentPageIdentifier = !lastError && resp && resp.value ? { value: resp.value, kind: resp.kind } : null;
      refreshSiteIdentifierOffer();
    });
  };

  requestPageTotpCandidate = function (tabId) {
    if (typeof tabId !== 'number' || typeof chrome.tabs.sendMessage !== 'function') return;
    chrome.tabs.sendMessage(tabId, { type: 'queryTotpCandidate' }, (resp) => {
      // Reading lastError marks it "checked" so Chrome doesn't log an "Unchecked
      // runtime.lastError" warning when the tab has no content script listening
      // (chrome:// pages, the Web Store, etc.).
      const lastError = chrome.runtime.lastError;
      if (lastError || !resp || !resp.candidate || lockedMode !== null) return;
      totpPasteInput.value = resp.candidate;
      addTotpSection.hidden = false;
    });
  };

  // Mirrors requestPageTotpCandidate: asks the active tab's content script whether this
  // page currently has a new-password field, and shows/hides the Generate section
  // accordingly. Restricted to "there is a field to fill" for a concrete reason (Decision
  // 7 of the design spec): without a target field, the only place to put a freshly
  // generated secret would be the system clipboard, and the extension has no bridge call
  // equivalent to the app's own ClipboardAutoClear — so this popup action must never
  // create that secret-in-clipboard state in the first place.
  requestPageNewPasswordField = function (tabId) {
    if (typeof tabId !== 'number' || typeof chrome.tabs.sendMessage !== 'function') return;
    chrome.tabs.sendMessage(tabId, { type: 'queryNewPasswordField' }, (resp) => {
      const lastError = chrome.runtime.lastError;
      if (lastError || !resp || !resp.hasNewPasswordField || lockedMode !== null) return;
      generatePasswordSection.hidden = false;
    });
  };

  // Generates a password via the bridge. The actual fill into the active tab is NOT done
  // here: background.js's handleRuntimeMessage relays a successful generatedPassword
  // response through the exact same relayFillToActiveTab/sendApplyFill path
  // fillCredential already uses (query-the-active-tab, hostname pre-check, scope-to-
  // frameId-0 all included) — this function used to hand-roll that same sequence itself,
  // which is how it ended up as a second, less careful copy missing the hostname check.
  // The response is stripped the same way fillCredential's is, so the generated password
  // never enters this popup's JS runtime at all; `generatedPasswordFilled` is the whole
  // of the success signal, and branching on it rather than on a password's presence is
  // what makes that stripping real instead of merely intended.
  // `url` travels alongside `domain` in the request purely so that relay has a page URL
  // to compare against the active tab's URL; the app only ever reads `domain` from this
  // message (PasswordRulesCatalog.rules(forHost:)), so the extra field is inert on the
  // wire.
  handleGeneratePasswordClick = function (activeTabUrl) {
    generatePasswordErrorEl.hidden = true;
    let domain;
    try {
      domain = new URL(activeTabUrl).hostname;
    } catch (e) {
      generatePasswordErrorEl.textContent = i18n.t('noPageDomain');
      generatePasswordErrorEl.hidden = false;
      return;
    }
    chrome.runtime.sendMessage({ type: 'generatePassword', domain, url: activeTabUrl }, (response) => {
      if (!response || response.type !== 'generatedPasswordFilled') {
        generatePasswordErrorEl.textContent = describeSaveProposalOutcome(response);
        generatePasswordErrorEl.hidden = false;
        return;
      }
      window.close();
    });
  };

  generatePasswordBtn.onclick = () => handleGeneratePasswordClick(currentTabUrl);

  function closeCategoryMenu() {
    categoryMenu.hidden = true;
    categoryBtn.setAttribute('aria-expanded', 'false');
  }

  buildAddEntryMenu();
  emptyAddLogin.addEventListener('click', () => openAddEntry('Login'));
  categoryBtn.addEventListener('click', () => {
    closeHeaderMenus();
    categoryMenu.hidden = !categoryMenu.hidden;
    categoryBtn.setAttribute('aria-expanded', String(!categoryMenu.hidden));
  });
  categoryWrap.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || categoryMenu.hidden) return;
    event.preventDefault();
    closeCategoryMenu();
    categoryBtn.focus?.();
  });
  vaultSearch.addEventListener('input', () => {
    closeHeaderMenus();
    const query = vaultSearch.value.trim();
    if (!query) {
      selectCategory(selectedCategory, { keepSearch: true });
      return;
    }
    querySearch(query);
  });
  // A press outside the header controls closes whatever dropdown is open.
  document.addEventListener?.('pointerdown', (event) => {
    const inside = [addEntryBtn, addEntryMenu, moreMenuBtn, moreMenu, helpPopover]
      .some((node) => node.contains?.(event.target));
    if (!inside) closeHeaderMenus();
    if (!categoryWrap.contains?.(event.target)) closeCategoryMenu();
  });

  function showMenuFeedback(text, success = false) {
    lockErrorEl.setAttribute('data-success', String(success));
    lockErrorEl.textContent = text;
    lockErrorEl.hidden = false;
  }

  openAppMenuBtn.addEventListener('click', () => {
    moreDropdown.close(false);
    lockErrorEl.hidden = true;
    void sendPopupMessage({ type: 'openApp' }).then((response) => {
      if (response?.type === 'ok') {
        window.close?.();
        return;
      }
      showMenuFeedback(response?.type === 'pairingRequired' ? i18n.t('connectBrowserFirst') : i18n.t('openAppFailed'));
    });
  });
  passwordGeneratorMenuBtn.addEventListener('click', openGenerator);
  clearSignInExceptions.addEventListener('click', async (event) => {
    if (!event.isTrusted || browserChrome.hidden || clearSignInExceptions.disabled) return;
    moreDropdown.close(true);
    lockErrorEl.hidden = true;
    clearSignInExceptions.disabled = true;
    const requestId = browseRequestId;
    const response = await sendPopupMessage({ type: 'clearSocialSignInNeverAsk' });
    clearSignInExceptions.disabled = false;
    if (requestId !== browseRequestId || browserChrome.hidden) return;
    const success = response?.type === 'ok';
    showMenuFeedback(i18n.t(success ? 'socialSignInExceptionsCleared' : 'socialSignInExceptionsClearFailed'), success);
  });
  helpMenuBtn.addEventListener('click', () => {
    closeHeaderMenus();
    helpPopover.hidden = false;
    helpBackBtn.focus?.();
  });
  helpBackBtn.addEventListener('click', () => closeHelp(true));
  helpPopover.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault?.();
    closeHelp(true);
  });
  lockVaultBtn.addEventListener('click', () => {
    if (lockVaultBtn.disabled) return;
    lockVaultBtn.disabled = true;
    lockErrorEl.hidden = true;
    chrome.runtime.sendMessage({ type: 'lockVault' }, (result) => {
      void chrome.runtime.lastError;
      lockVaultBtn.disabled = false;
      moreDropdown.close(false);
      if (result?.type === 'ok' || result?.type === 'locked') {
        presentExplicitLock();
        return;
      }
      showMenuFeedback(result?.type === 'pairingRequired'
        ? i18n.t('connectBrowserFirst')
        : i18n.t('lockFailed'));
      moreMenuBtn.focus?.();
    });
  });
  chrome.commands?.getAll?.((commands) => {
    void chrome.runtime.lastError;
    const label = lockShortcutLabel(commands);
    lockShortcutHint.textContent = label;
    lockShortcutHint.hidden = !label;
  });

  // --- Page prompts (save login / save 2FA / settings) ---------------------------------
  // The background owns the record and its secret; this popup only draws the redacted view it is
  // given and answers with { promptId, action }. Asked for the tab this popup was opened for
  // (currentWindow is correct here: unlike prompt.html, this page IS the toolbar popup of that
  // window), so a prompt raised in another tab is never shown against this one.
  const promptApi = {
    send: (message, cb) => chrome.runtime.sendMessage(message, (response) => {
      void chrome.runtime.lastError;
      cb(response);
    }),
    settings: promptCardApi.chromeSettingsStore(chrome, autofillSettings),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (id) => clearTimeout(id),
    now: () => Date.now(),
    done: () => requestPendingPrompt(true),
    reload: () => requestPendingPrompt(false)
  };

  function releasePrompt() {
    promptOwnsPopup = false;
    if (promptController) {
      promptController.dispose();
      promptController = null;
    }
  }

  function showPromptCard(view) {
    if (pendingPasskeyOwnsPopup) return;
    if (promptController) promptController.dispose();
    promptOwnsPopup = true;
    browseRequestId += 1;
    showPanel('prompt');
    promptController = promptCardApi.render(document, promptCardRoot, view, promptApi);
  }

  // closeWhenEmpty: after the user answered, an empty queue means the job is done and the popup
  // closes (like a finished ceremony). Everywhere else an empty answer just hands the popup back
  // to the ordinary list.
  requestPendingPrompt = function (closeWhenEmpty, knownTab) {
    const revision = ++promptRevision;
    const withTab = (tab) => {
      if (!tab || typeof tab.id !== 'number') {
        if (closeWhenEmpty) window.close();
        return;
      }
      chrome.runtime.sendMessage({ type: 'getPrompt', tabId: tab.id }, (response) => {
        void chrome.runtime.lastError;
        if (revision !== promptRevision) return;
        if (response && response.type === 'prompt') {
          showPromptCard(response.prompt);
          return;
        }
        const hadPrompt = promptOwnsPopup;
        releasePrompt();
        if (closeWhenEmpty) window.close();
        else if (hadPrompt) resumeOrdinaryPopup();
      });
    };
    if (knownTab) { withTab(knownTab); return; }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      void chrome.runtime.lastError;
      withTab(tabs && tabs[0]);
    });
  };

  // A prompt arriving, expiring or being dropped while this popup is open. A save in flight is
  // never interrupted, and the card already showing a still-pending prompt is left as it is.
  if (chrome.storage.onChanged) chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'session' || !changes.pendingPrompts) return;
    if (promptController && promptController.busy()) return;
    const list = changes.pendingPrompts.newValue;
    if (promptController && Array.isArray(list) && list.some((r) => r && r.id === promptController.id)) return;
    requestPendingPrompt(false);
  });

  // A pending ceremony is checked first and, when present, owns the popup outright: the
  // popup was opened *by* that ceremony, and the user is being asked to make a security
  // decision. Running the ordinary credential lookup alongside it would let whichever
  // callback resolved last win the panel.
  //
  // Wrapped in a named, exported function (rather than run inline) so tests can re-invoke
  // this exact composition after seeding a pending ceremony, instead of hand-rolling the
  // rehydrate/refresh/tookOver sequence themselves — a hand-rolled copy in a test would not
  // notice a regression at this call site (e.g. refreshPasskeyProxy() moving back below the
  // `if (tookOver) return;` line).
  function resumeOrdinaryPopup() {
    passkeyPopupClaim = null;
    releasePrompt();
    emptyTitleEl.textContent = i18n.t('loading');
    showPanel('empty');
    initPasskeySettingsToggle();
    if (ordinaryPopupInitialized) {
      reloadCurrentContext();
      requestPendingPrompt(false);
      return;
    }
    ordinaryPopupInitialized = true;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!pendingPasskeyOwnsPopup) {
        if (tab && !isSiteUrl(tab.url)) {
          // A programmatic open from inline Unlock may not receive the activeTab URL grant.
          chrome.runtime.sendMessage({ type: 'resolveInlineUnlockTab', tabId: tab.id }, (reply) => {
            const resolved = !chrome.runtime.lastError && reply?.type === 'inlineUnlockTab';
            if (!pendingPasskeyOwnsPopup) loadForActiveTab(resolved ? { ...tab, url: reply.url } : tab);
          });
        } else loadForActiveTab(tab);
      }
      // Not awaited: the ordinary list shows at once and a pending prompt takes over when the
      // background answers, so a slow app lookup cannot delay the popup.
      requestPendingPrompt(false, tabs[0]);
    });
  }

  // The popup can already be open while native code prepares the ceremony. Observe
  // both the checking reservation and its ready replacement; openPopup() does not
  // reload an existing popup. Ignore local storage changes and invalidate any old
  // browse response before the security confirmation takes ownership of the UI.
  if (chrome.storage.onChanged) chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'session') return;
    if (changes.vaultLockedNotice) presentExplicitLock();
    if (changes[LAST_PASSKEY_FAILURE_KEY]) {
      pendingPasskeyRevision += 1;
      const failure = changes[LAST_PASSKEY_FAILURE_KEY].newValue;
      // A late failure from a cancelled request must not cover the next approval.
      if (failure && pendingPasskeyOwnsPopup && activePasskeyRequestId !== null
        && failure.requestId !== activePasskeyRequestId) return;
      visiblePasskeyFailure = failure || null;
      if (failure) { showPasskeyFailure(failure); return; }
    }
    if (!changes[PENDING_PASSKEY_KEY]) return;
    pendingPasskeyRevision += 1;
    browseRequestId += 1;
    const pending = changes[PENDING_PASSKEY_KEY].newValue;
    if (!pending && visiblePasskeyFailure) { showPasskeyFailure(visiblePasskeyFailure); return; }
    if (pending && visiblePasskeyFailure && pending.requestId === visiblePasskeyFailure.requestId) { showPasskeyFailure(visiblePasskeyFailure); return; }
    visiblePasskeyFailure = null;
    const previouslyOwned = pendingPasskeyOwnsPopup;
    pendingPasskeyOwnsPopup = !!(pending && (pending.phase === 'checking' || pending.phase === 'completing' || choosePasskeyPanel(pending)));
    if (pendingPasskeyOwnsPopup) renderPasskeyCeremonyPanel(pending);
    else if (previouslyOwned) resumeOrdinaryPopup();
  });

  initPasskeyPopupUI = function () {
    rehydratePendingPasskeyCeremony((tookOver) => {
      refreshPasskeyProxy();
      if (!tookOver) resumeOrdinaryPopup();
    });
  };
  initPasskeyPopupUI();
  // Test harnesses run this block without a window.
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pagehide', () => {
    browseRequestId++;
    if (lockedMode !== null) clearUnlockPanel();
  });
}

if (typeof module !== 'undefined') {
  module.exports = {
    lockShortcutLabel,
    identityListAsCredentials,
    addressFormName,
    classifyGetCredentialsResponse: bridgeStatus.classifyGetCredentialsResponse,
    isPairingChallengeFresh,
    normalizePairingCode,
    pairingStartErrorKey,
    PAIRING_CHALLENGE_TTL_MS,
    LOCKED_TITLE_TEXT,
    LAUNCH_POLL_INTERVAL_MS,
    LAUNCH_POLL_MAX_ATTEMPTS,
    lockedPanelModel,
    classifyLaunchResponse,
    presentLockedPanel,
    submitUnlockPassword,
    unlockWithDevice,
    startLaunchFlow,
    EMPTY_LIST_TITLE_TEXT,
    FAVORITES_HEADER_TEXT,
    NO_FAVORITES_TEXT,
    isSiteUrl,
    PAIRING_PANEL_TITLE_TEXT,
    LOCKED_POLL_INTERVAL_MS,
    startLockedPolling,
    stopLockedPolling,
    shouldShowTotpCircle,
    createTotpCircleController,
    buildTotpCircleElement,
    buildPasskeyBadgeElement,
    renderCredentials,
    totpRemainingFraction,
    totpRingDashOffset,
    tickTotpRings,
    registerTotpRing,
    TOTP_RING_PERIOD_SECONDS,
    TOTP_RING_CIRCUMFERENCE,
    validateTotpPasteInput,
    isBase32PasteSecret,
    describeSaveProposalOutcome,
    renderTotpPicker,
    routeTotpCandidate,
    requestPendingPrompt,
    handleAddTotpClick,
    requestPageTotpCandidate,
    requestPageNewPasswordField,
    handleGeneratePasswordClick,
    PENDING_PASSKEY_KEY,
    passkeyCeremonySummary,
    passkeyTargetSummary,
    choosePasskeyPanel,
    passkeyProxyStatusText,
    browserManagerDiagnosticsText,
    rehydratePendingPasskeyCeremony,
    renderPasskeyCeremonyPanel,
    renderPasskeyPicker,
    sendPasskeyCreateConfirm,
    sendPasskeyGetApprove,
    sendPasskeyCancel,
    initPasskeySettingsToggle,
    refreshPasskeyProxy,
    initPasskeyPopupUI
  };
}
