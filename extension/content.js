(function () {
  // letterFromTitle/colorForTitle decide an entry's avatar letter and colour — single-sourced
  // in shared/entry-visuals.js (see its header comment) so the popup and this panel can never
  // disagree about the same entry's colour. manifest.json loads entry-visuals.js as a
  // preceding <script>, so in a page these are already globals by the time this IIFE runs;
  // node has no such script tag (tests `require('../content.js')` directly), so require them
  // there instead — the same three-world seam entry-visuals.js itself is built for.
  const entryVisuals = typeof require === 'function'
    ? require('./shared/entry-visuals.js')
    : { letterFromTitle: window.letterFromTitle, colorForTitle: window.colorForTitle };
  const letterFromTitle = entryVisuals.letterFromTitle;
  const colorForTitle = entryVisuals.colorForTitle;

  // Pure helpers shared with the popup and the service worker live in shared/.
  // manifest.json loads those files as classic scripts before this one, so the
  // names are already globals here. Node tests require this file directly and
  // have no script tags, so the require() branch loads the same modules.
  // Bindings stay inside this function. A top-level const in this file with
  // the same name as one of those scripts is a load-time SyntaxError in the
  // page (see tests/scriptScopes.test.js).
  //
  // Read the `mypass*` bags by bare name. They are `var`s in the shared
  // scripts above, so they live in this extension's content-script scope.
  // Do not switch this to the page global object: that object is the page,
  // it has no findLoginForm, and the call throws "is not a function"
  // (seen on linkedin.com/feed).
  const shared = typeof require === 'function'
    ? {
        urlMatch: require('./shared/url-match.js'),
        bridgeStatus: require('./shared/bridge-status.js'),
        base32: require('./shared/base32.js'),
        formDetection: require('./shared/form-detection.js'),
        otpBoxes: require('./shared/otp-boxes.js'),
        automaticCode: require('./shared/automatic-code.js'),
        addressForm: require('./shared/address-form.js'),
        registrationForm: require('./shared/registration-form.js'),
        cardForm: require('./shared/card-form.js'),
        paymentCard: require('./shared/payment-card.js'),
        totpDetection: require('./shared/totp-detection.js'),
        pageIdentifier: require('./shared/page-identifier.js'),
        securityWatch: require('./shared/security-watch.js'),
        autofillSettings: require('./shared/autofill-settings.js'),
        placement: require('./shared/placement.js'),
        socialSignIn: require('./shared/social-sign-in.js'),
        i18n: require('./shared/i18n.js'),
      }
    : {
        urlMatch: mypassUrlMatch,
        bridgeStatus: mypassBridgeStatus,
        base32: mypassBase32,
        formDetection: mypassFormDetection,
        otpBoxes: mypassOtpBoxes,
        automaticCode: mypassAutomaticCode,
        addressForm: mypassAddressForm,
        registrationForm: mypassRegistrationForm,
        cardForm: mypassCardForm,
        paymentCard: mypassPaymentCard,
        totpDetection: mypassTotpDetection,
        pageIdentifier: mypassPageIdentifier,
        securityWatch: mypassSecurityWatch,
        autofillSettings: mypassAutofillSettings,
        placement: mypassPlacement,
        socialSignIn: mypassSocialSignIn,
        i18n: mypassI18n,
      };
  const hostnameMatches = shared.urlMatch.hostnameMatches;
  const fillTargetMatches = shared.urlMatch.fillTargetMatches;
  const securityWatch = shared.securityWatch;
  const i18n = shared.i18n;
  const classifyGetCredentialsResponse = shared.bridgeStatus.classifyGetCredentialsResponse;
  const isBase32Secret = shared.base32.isBase32Secret;
  const {
    scoreUsernameLikeness,
    findBestUsernameInput,
    scoreOtpLikeness,
    findOtpField,
    isFieldVisible,
    isNewPasswordCandidate,
    findFillableFields,
    findLoginForm,
  } = shared.formDetection;
  const {
    detectOtpauthLink,
    detectOtpauthText,
    detectManualSetupKey,
    decodeQrFromImage,
    detectQrCandidate,
    detectTotpCandidateWithPriority,
    shouldShowTotpBanner,
    forgetDecodedQr,
  } = shared.totpDetection;

  // Which behaviours may run outside the top frame. Stated once, as data, rather than as
  // `window.top === window` scattered through the file: the policy is then testable without
  // a DOM, and adding a behaviour forces a decision about frames instead of inheriting one.
  // Unknown names are NOT enabled — a banner added later without a policy entry must not
  // quietly start rendering inside every ad frame on the web.
  const FRAME_FEATURE_POLICY = {
    inlineIcon: 'allFrames',
    saveBanner: 'topOnly',
    totpBanner: 'topOnly',
    totpScan: 'topOnly',
    totpCandidateQuery: 'topOnly',
    newPasswordFieldQuery: 'topOnly',
    pageIdentifierQuery: 'topOnly',
    pendingOpenFill: 'topOnly',
    // The registration form identity icon and its fill: page data from the vault (Address
    // entries), like the address autofill, which also runs in the top frame only.
    identityIcon: 'topOnly',
    // The card number field icon of a checkout and its fill: vault cards go into the https top
    // frame only (an embedded payment frame is a later stage).
    cardIcon: 'topOnly',
    cardCapture: 'topOnly',
    // The code of the step after an explicit login fill. A frame also has to share the top page's
    // origin (sharesTopOrigin, and the service worker checks it again).
    automaticCode: 'allFrames',
    // The social sign-in click recording and the ring around the remembered button: the page's
    // own sign-in buttons (an embedded frame records nothing and is never ringed).
    socialSignIn: 'topOnly',
  };

  function isFeatureEnabledInFrame(feature, isTopFrame) {
    const policy = FRAME_FEATURE_POLICY[feature];
    if (!policy) return false;
    return policy === 'allFrames' || isTopFrame === true;
  }

  // Which fields an applyFill message writes into. Extracted from the message listener
  // below — which is unreachable from the node tests, living inside the browser-only
  // wiring guard — precisely because the destination of a fill is the thing that must be
  // testable. The existing test for the popup's Generate button asserted the relayed
  // message payload and never which input received it, which is how the bug this
  // function's `newPassword` branch fixes shipped.
  //
  // Three cases, in priority order:
  //
  //  1. An inline reply is handled by applyInlineCredential and cannot fall back to popup discovery.
  //  2. `fillTarget: 'newPassword'` — a popup-originated generated password. The popup
  //     has no clicked field, and falling back to findLoginForm() here wrote the new
  //     secret over the CURRENT-password box on a change-password form (current / new /
  //     confirm), since findLoginForm returns the first visible password input in
  //     document order. That is exactly the outcome the inline panel's own
  //     new-password-only gating exists to prevent, arriving through the other surface.
  //     Signup forms only appeared to work because there the first password field happens
  //     to be the new-password field. When no new-password field is found this fills
  //     NOTHING — never the first password field — because the safe failure for a
  //     generated password is to go nowhere.
  //  3. Everything else: the popup's ordinary credential fill uses findFillableFields
  //     for the username, password and OTP, including a username-only first step.
  function resolveApplyFillTargets(message, target, root) {
    if (target || message?.inlineRequestId !== undefined) return resolveFillTargets(target);

    const scope = root || document;
    if (message && message.fillTarget === 'newPassword') {
      const field = findFillableFields(scope).find(
        (candidate) => candidate.kind === 'password' && candidate.isNewPassword
      );
      return { usernameInput: null, passwordInput: field ? field.input : null, otpInput: null };
    }

    // findLoginForm requires a password field, so a phone-only or email-only first
    // step (no password yet) used to resolve to nothing and the popup wrote nowhere.
    // The username field findFillableFields already recognized is the fill target.
    const fields = findFillableFields(scope);
    return {
      usernameInput: fields.find(({ kind }) => kind === 'username')?.input || null,
      passwordInput: fields.find(({ kind, isNewPassword }) => kind === 'password' && !isNewPassword)?.input || null,
      otpInput: fields.find(({ kind }) => kind === 'otp')?.input || null,
    };
  }

  // Legacy target projection for single-field actions. Inline Login writes additionally
  // revalidate their captured group in applyInlineCredential.
  function resolveFillTargets(target) {
    if (!target || !target.input) {
      return { usernameInput: null, passwordInput: null, otpInput: null };
    }
    return {
      usernameInput: target.kind === 'username' ? target.input : null,
      passwordInput: target.kind === 'password' ? target.input : null,
      otpInput: target.kind === 'otp' ? target.input : null,
    };
  }

  function isCurrentInlineControl(input, target, root) {
    return input.isConnected && input.ownerDocument === root && input.form === target.form
      && isFieldVisible(input) && !shared.formDetection.isEffectivelyDisabled(input);
  }

  function passwordAutocomplete(input) {
    const tokens = (input.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    return tokens.find((token) => token === 'current-password' || token === 'new-password') || '';
  }

  function matchingInlineControls(form, identity) {
    return shared.formDetection.formControlList(form).filter((control) => control[identity.key] === identity.value);
  }

  function snapshotInlineControl(input, kind) {
    const { ownerDocument, form } = input;
    const target = { input, kind, document: ownerDocument, form, root: input.getRootNode?.() };
    if (kind === 'password') {
      target.autocomplete = passwordAutocomplete(input);
      const identity = input.id ? { key: 'id', value: input.id } : { key: 'name', value: input.name };
      if (form && identity.value && matchingInlineControls(form, identity).length === 1) {
        target.identity = identity;
        target.name = input.name;
      }
    }
    return target;
  }

  function resolveReplacementPasswordTarget(target, root) {
    const { form, identity } = target;
    let input = target.input;
    if (target.document !== root) return null;
    if (!input.isConnected) {
      // A form-less field, or a replacement of the whole form, has no stable scope.
      if (!identity || !form?.isConnected || form.ownerDocument !== root) return null;
      const matches = matchingInlineControls(form, identity);
      if (matches.length !== 1 || matches[0].name !== target.name) return null;
      input = matches[0];
    }
    return input.tagName === 'INPUT' && input.type === 'password'
      && passwordAutocomplete(input) === target.autocomplete && isCurrentInlineControl(input, target, root)
      && shared.formDetection.isControlOnPage(input)
      ? input : null;
  }

  function snapshotLoginSelection(input, kind) {
    const target = snapshotInlineControl(input, kind);
    if (kind === 'otp') return target;
    const group = shared.formDetection.loginGroup(input);
    target.login = true;
    target.group = group.scope;
    if (kind === 'password' && group.current !== input) return null;
    if (kind === 'username' && !shared.formDetection.isInlineLoginUsername(input)) return null;
    if (group.ambiguous || group[kind === 'password' ? 'current' : 'username'] !== input) return target;
    const companion = kind === 'password' ? group.username : group.current;
    if (companion) {
      target.companion = snapshotInlineControl(companion, kind === 'password' ? 'username' : 'password');
    }
    return target;
  }

  function applyInlineCredential(message, target, root, pageUrl, write) {
    if (!target) return;
    const detection = shared.formDetection;
    const live = (snapshot, allowReplacement) => {
      const input = allowReplacement ? resolveReplacementPasswordTarget(snapshot, root) : snapshot.input;
      if (!sameInlinePage(message.url, pageUrl()) || !input || input.getRootNode() !== snapshot.root || !isCurrentInlineControl(input, snapshot, root)
        || !detection.isControlOnPage(input) || detection.isLiveCardField(input, root)) return null;
      if (snapshot.kind === 'password' && detection.loginGroup(input).current !== input) return null;
      if (snapshot.kind === 'username' && !detection.isInlineLoginUsername(input)) return null;
      if (snapshot.kind === 'otp') {
        const scope = input.getRootNode();
        if (!shared.otpBoxes.groupOf(scope, input) && findOtpField(scope) !== input) return null;
      }
      return input;
    };
    const clicked = live(target, target.kind === 'password');
    const valueFor = (kind) => kind === 'otp' ? message.totp : message[kind];
    const value = valueFor(target.kind);
    if (!clicked || !value || (target.group && detection.loginGroup(clicked).scope !== target.group)) return;
    const wrote = write(clicked, value);

    // Writing the clicked field can synchronously replace a form, change target roles or edit
    // the companion. Recheck the original companion and its relationship before touching it.
    if (!target.companion || !live({ ...target, input: clicked }, false)) return wrote;
    const companion = live(target.companion, false);
    const group = detection.loginGroup(clicked);
    const otherKind = target.companion.kind;
    const otherValue = valueFor(otherKind);
    if (!companion || group.ambiguous || group.scope !== target.group || !otherValue
      || group[target.kind === 'password' ? 'current' : 'username'] !== clicked
      || group[otherKind === 'password' ? 'current' : 'username'] !== companion
      || companion.value === otherValue) return wrote;
    return write(companion, otherValue, true) || wrote;
  }

  function sameInlinePage(firstUrl, secondUrl) {
    try {
      const first = new URL(firstUrl);
      const second = new URL(secondUrl);
      return first.origin === second.origin && first.pathname === second.pathname;
    } catch {
      return false;
    }
  }

  function createInlineFillIntent() {
    const ttlMs = 5000;
    let nextId = 0;
    let pending = null;
    return {
      select(event, entryId, url, target, now, sendMessage) {
        return handleEntrySelect(event, entryId, url, (message) => {
          // This callback only runs for trusted selection. The reply carries the id so
          // late or repeated replies cannot claim another selection or become popup fills.
          const requestId = ++nextId;
          pending = { requestId, target, url, at: now };
          sendMessage({ ...message, inlineRequestId: requestId,
            ...(target.kind === "otp" ? { codeOnly: true } : {}),
            ...(target.login && target.kind === 'username' && !target.companion ? { rememberLoginStep: true } : {}),
          });
        });
      },
      take(message, pageUrl, root, now) {
        if (!pending || pending.requestId !== message.inlineRequestId) return null;
        const { target, url, at } = pending;
        pending = null;
        if (now - at > ttlMs || target.document !== root
          || !sameInlinePage(url, pageUrl) || !sameInlinePage(url, message.url)) return null;
        return target;
      },
      clear() { pending = null; },
    };
  }

  // Panel state is a function of the connection state and the field kind, never of which
  // element was clicked. Extracted as a pure function for the same reason Stage 6 extracted
  // choosePasskeyPanel: routing is the part worth testing, and a DOM makes it untestable.
  function chooseInlinePanel(response, fieldKind, settings) {
    const kind = classifyGetCredentialsResponse(response);
    if (kind === 'locked') return { panel: 'locked', entries: [] };
    if (kind === 'pairingRequired') return { panel: 'pairingRequired', entries: [] };
    if (kind !== 'credentialList') return { panel: 'unavailable', entries: [] };

    const all = response.credentials || [];
    const matched = fieldKind === 'otp' ? all.filter((entry) => entry.hasTotp) : all;
    const entries = shared.autofillSettings.filterSuggestionEntries(matched, settings);
    return entries.length === 0 ? { panel: 'empty', entries: [] } : { panel: 'entries', entries };
  }

  // The identity panel of a registration form field lists the vault's people first, then the
  // addresses no person links (the background answers `identityList` with id, kind and title, and
  // an address's name; a person row carries no person value, only its linked address ids, the
  // first one being the default). `addresses` is every address, for a person row's address picker. Same panel states
  // as chooseInlinePanel; an empty vault says there is no person or address rather than no login.
  function chooseIdentityPanel(response) {
    if (response && response.type === 'locked') return { panel: 'locked', entries: [] };
    if (response && response.type === 'pairingRequired') return { panel: 'pairingRequired', entries: [] };
    if (!response || response.type !== 'identityList' || !Array.isArray(response.entries)) {
      return { panel: 'unavailable', entries: [] };
    }
    const entries = response.entries
      .filter((entry) => entry && typeof entry.id === 'string' && entry.id && typeof entry.title === 'string')
      .map((entry) => ({
        id: entry.id,
        kind: entry.kind === 'person' ? 'person' : 'address',
        title: entry.title,
        username: entry.kind !== 'person' && typeof entry.username === 'string' ? entry.username : '',
        addressIds: entry.kind === 'person' && Array.isArray(entry.addressIds)
          ? entry.addressIds.filter((id) => typeof id === 'string' && id) : [],
        hasTotp: false,
      }));
    const addresses = (Array.isArray(response.addresses) ? response.addresses : [])
      .filter((entry) => entry && typeof entry.id === 'string' && entry.id && typeof entry.title === 'string')
      .map((entry) => ({ id: entry.id, kind: 'address', title: entry.title,
        username: typeof entry.username === 'string' ? entry.username : '', hasTotp: false }));
    return entries.length === 0 ? { panel: 'identityEmpty', entries: [], addresses }
      : { panel: 'entries', entries, addresses };
  }

  // The inline identity fill of one page. Each selection draws the next id, and a reply applies
  // only while its id is still the latest: choosing person B while A's reply is pending drops
  // A's reply whole (before or during the fill, through `stillCurrent`), so two identities are
  // never mixed in one form. `send(message, reply)` asks the background and
  // `fill(selection, values, stillCurrent)` writes; per request, `isPageCurrent()` says the page
  // and the clicked field are unchanged.
  function createIdentityFiller({ send, profile, fill }) {
    let latest = 0;
    return function requestIdentityFill(entry, selection, addressId, url, isPageCurrent) {
      latest += 1;
      const selectionId = latest;
      const stillCurrent = () => selectionId === latest && isPageCurrent();
      const person = entry.kind === 'person';
      const message = { type: 'fillIdentity', id: entry.id, url };
      if (person) message.kind = 'person';
      if (person && addressId) message.addressId = addressId;
      send(message, (response) => {
        if (!response || response.type !== 'identity' || !stillCurrent()) return;
        const values = person ? (response.person ? profile(response.person, response.address) : null)
          : response.address;
        if (!values) return;
        fill(selection, values, stillCurrent);
      });
      return selectionId;
    };
  }

  // The card menu of a checkout's number field. The background answers `cardList` with id, brand,
  // last four and holder only; a row reads "Visa •••• 4242" (or "Card •••• 4242" without a brand)
  // over the holder. Same panel states as chooseIdentityPanel.
  function chooseCardPanel(response) {
    if (response && response.type === 'locked') return { panel: 'locked', entries: [] };
    if (response && response.type === 'pairingRequired') return { panel: 'pairingRequired', entries: [] };
    if (!response || response.type !== 'cardList' || !Array.isArray(response.cards)) {
      return { panel: 'unavailable', entries: [] };
    }
    const entries = response.cards
      .filter((card) => card && typeof card.id === 'string' && card.id
        && typeof card.last4 === 'string' && /^\d{4}$/.test(card.last4))
      .map((card) => ({
        id: card.id,
        kind: 'card',
        title: (typeof card.brand === 'string' && card.brand ? card.brand : i18n.t('cardGeneric'))
          + ' \u2022\u2022\u2022\u2022 ' + card.last4,
        username: typeof card.holder === 'string' ? card.holder : '',
        hasTotp: false,
      }));
    return entries.length === 0 ? { panel: 'cardEmpty', entries: [] } : { panel: 'entries', entries };
  }

  // The card number control each MyPass fill wrote into, with the digits it wrote: the save offer
  // after Pay leaves a card MyPass filled alone (a user's own typing is not in this map).
  const cardFilledNumbers = new WeakMap();

  // A card reply that tells the page MyPass is locked, unpaired or no longer serving cards, or
  // that the worker's card authorization changed since the request (`card_stale`).
  function revokesCardSelections(response) {
    return !!response && (response.type === 'locked' || response.type === 'pairingRequired'
      || (response.type === 'error' && (response.code === 'card_stale' || response.code === 'card_disabled')));
  }

  // The inline card fill of one page, like createIdentityFiller: only the latest selection's reply
  // fills, and only while `isPageCurrent()` says the page and the clicked field are unchanged.
  // `send(message, reply)` asks the background, `fill(selection, card, stillCurrent)` writes.
  // A reply or menu that reveals a lock (`invalidate`) retires every selection still pending.
  function createCardFiller({ send, fill }) {
    let latest = 0;
    let latestAt = 0;
    function requestCardFill(entry, selection, url, isPageCurrent) {
      latest += 1;
      latestAt = Date.now();
      const selectionId = latest;
      const stillCurrent = () => selectionId === latest && isPageCurrent();
      send({ type: 'fillCard', id: entry.id, url }, (response) => {
        if (revokesCardSelections(response) && (response.code !== 'card_stale' || selectionId === latest)) {
          requestCardFill.invalidate();
        }
        if (!response || response.type !== 'card' || !response.card || !stillCurrent()) return;
        fill(selection, response.card, stillCurrent);
      });
      return selectionId;
    }
    // A lock notice delayed past an unlock retires only a selection made before that lock.
    requestCardFill.invalidate = (before = Infinity) => {
      if (latestAt <= before) latest += 1;
    };
    return requestCardFill;
  }

  // The login a user's submit hands to the save prompt, read from the controls found when the page
  // loaded but checked again at the submit: a page can turn those controls into checkout fields
  // later (a "Month" box becomes the card's expiry once a card number mounts, an input is reused
  // as the card number or CVC). Check form ownership and the live card role before reading
  // either value, including card controls that cannot be filled.
  function submittedLoginValues(loginForm, cardNodes) {
    const { form, passwordInput, usernameInput } = loginForm;
    const current = (input) => !!input && input.isConnected && input.form === form && !cardNodes.has(input);
    if (!current(passwordInput)) return null;
    return { username: current(usernameInput) ? usernameInput.value : '', password: passwordInput.value };
  }

  // Whether an icon of `kind` still belongs on `input` given the live checkout sets: a card icon
  // only on a checkout number field that gets one, any other icon never on a checkout card field.
  // Checked by each sweep, and again when an icon is activated and when its menu reply arrives,
  // because a page can change a field's role through its attributes alone, which schedules no sweep.
  function iconKindFits(kind, input, cardInputs, cardNodes) {
    return kind === 'card' ? cardInputs.has(input) : !cardNodes.has(input);
  }

  // The inline icons a sweep takes down before it attaches any: a card icon whose field is no
  // longer in `cardInputs` (the checkout number fields that get the card icon now), and any other
  // icon on a field of the live checkout set `cardNodes` (a login or identity field the page
  // reused as a card field). `closePanel` says one of them anchors the open or pending menu,
  // whose reply must then be dropped. `attached` maps each input to its record's `kind`.
  function staleIconInputs(attached, cardInputs, cardNodes, panelAnchor) {
    const release = [];
    attached.forEach((record, input) => {
      if (!iconKindFits(record.kind, input, cardInputs, cardNodes)) release.push(input);
    });
    return { release, closePanel: !!panelAnchor && release.includes(panelAnchor) };
  }

  // The address picker of one person: the person's linked addresses in their order, then every
  // other address. Rows carry no values, only ids, titles and names.
  function personAddressChoices(person, addresses) {
    const byId = new Map((addresses || []).map((entry) => [entry.id.toLowerCase(), entry]));
    const linked = (person.addressIds || []).map((id) => byId.get(id.toLowerCase())).filter(Boolean);
    const linkedIds = new Set(linked.map((entry) => entry.id));
    return { linked, others: (addresses || []).filter((entry) => !linkedIds.has(entry.id)) };
  }

  // The inline icon is a control the PAGE can see and dispatch events at, unlike the popup.
  // Every activation path therefore requires a user-generated event. This is not defence in
  // depth against a spoofed tab: relayFillToActiveTab in background.js targets
  // sender.tab.id/sender.frameId/sender.documentId, i.e. exactly the document that sent the
  // request, so it needs no help from this gate to find the right tab. The gate exists
  // because the inline panel is injected into a page the attacker may control: without it,
  // page script could synthesize a click and trigger a fill/reveal the user never asked for.
  function isTrustedActivation(event) {
    return !!(event && event.isTrusted === true);
  }

  // Same trust gate as handleIconActivate/handleEntrySelect, generalized for the Save/Dismiss
  // buttons on the page-injected security warning (and any other control this script puts in a document the page can see). Those
  // buttons live in a document the page script can see and dispatch synthetic click events
  // at, unlike the popup, so every handler that sends a message or mutates state must first
  // confirm the event was user-generated. Returns a listener suitable for addEventListener,
  // rather than checking inline in each handler, so every banner button site gets the same
  // gate the same way.
  // `event.isTrusted` alone does NOT prove a person acted: form.requestSubmit() and
  // form.submit-by-script run from page code still dispatch a submit event whose isTrusted is
  // true. Opening browser UI (the popup or a window) needs a real gesture, so a login submit
  // must also happen inside a live user activation (navigator.userActivation.isActive: a click,
  // a tap or a non-modifier keydown within the last few seconds, set by the browser and not
  // forgeable from page script). That covers both a mouse click on a submit button and Enter in
  // a field, trusted or JS-handled, and fails closed where the API is missing. Limits, accepted:
  // a page that waits longer than the activation window before submitting gets no prompt, and a
  // page can still call requestSubmit() from inside a click the user really made.
  function hasLiveUserActivation(nav) {
    const target = nav === undefined ? (typeof navigator !== 'undefined' ? navigator : null) : nav;
    return !!(target && target.userActivation && target.userActivation.isActive === true);
  }

  function isUserSubmit(event, nav) {
    return isTrustedActivation(event) && hasLiveUserActivation(nav);
  }

  function createCardSubmitWatcher({ document, send, enabled, isUserSubmit, wasFilled, now = Date.now }) {
    const recent = new Map();
    function capture(group) {
      const card = shared.cardForm.capture(group);
      if (!card || wasFilled(group.fields.find(({ kind }) => kind === 'number').node, card.number)) return;
      const at = now();
      if (recent.has(card.number) && at - recent.get(card.number) < 2000) return;
      const { number } = card;
      recent.set(number, at);
      setTimeout(() => {
        if (recent.get(number) === at) recent.delete(number);
      }, 2000);
      send({ type: 'cardCapture', url: document.location.href, ...card });
    }

    return {
      onSubmit(event) {
        if (!enabled() || !isUserSubmit(event)) return;
        // Match the native form by identity so named controls cannot shadow its DOM members.
        const scope = event.currentTarget || document;
        capture(shared.cardForm.find(scope).find((group) => group.formElement === event.target));
      },
      onClick(event) {
        if (!enabled() || !isTrustedActivation(event)) return;
        const scope = event.currentTarget || document;
        const target = event.composedPath?.()[0] || event.target;
        const control = shared.cardForm.payControl(target);
        if (!control || control.getRootNode() !== scope) return;
        const group = shared.cardForm.groupFor(scope, control);
        if (shared.cardForm.isPayControl(control, group)) capture(group);
      },
    };
  }

  function trustedClickHandler(handler) {
    return function (event) {
      if (!isTrustedActivation(event)) return;
      handler(event);
    };
  }

  function handleIconActivate(event, requestPanel) {
    if (!isTrustedActivation(event)) return false;
    requestPanel();
    return true;
  }

  // The request carries no secret. The background resolves it natively and delivers
  // the values separately as applyFill.
  function handleEntrySelect(event, entryId, url, sendMessage) {
    if (!isTrustedActivation(event)) return false;
    sendMessage({ type: 'fillCredential', id: entryId, url });
    return true;
  }

  // The save-login and save-2FA offers used to be banners injected at the bottom of the page.
  // They are now prompts shown in the MyPass popup (or its window fallback): this script only
  // ASKS, and the background, which owns the pending record, validates the sender (tab, frame,
  // document, url), re-reads the offerSave* switches and decides how to surface it. The secret
  // travels once, to the background; the popup only ever receives a redacted view, and no
  // banner here means nothing in the page's DOM for page script to click or read.
  const PROMPT_DEDUPE_MS = 120000;

  // A login submit raises at most one prompt per distinct credential pair per 120 s (the
  // prompt's own lifetime): a re-submitted identical form must not keep re-opening the popup
  // after the user dismissed it. Returns whether a request was sent.
  //
  // The dedupe state must not keep the password itself (it would sit in this page's memory long
  // after the prompt was saved, dismissed or expired). It keeps a fingerprint of the password
  // under a random per-document salt, so a CHANGED password still counts as a new credential, and
  // the entry is dropped when its 120 s are up. The salt lives only in memory, is never sent
  // anywhere and is not shared between documents, so the fingerprint is not a reusable password
  // hash; it is also not a security primitive, only a way not to hold the plaintext.
  function passwordFingerprint(state, password) {
    if (!state.dedupeSalt) {
      const seed = new Uint32Array(2);
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
        crypto.getRandomValues(seed);
      } else {
        seed[0] = Math.random() * 0x100000000;
        seed[1] = Math.random() * 0x100000000;
      }
      state.dedupeSalt = [seed[0], seed[1]];
    }
    // Two salted 32-bit multiply-xor passes (FNV-1a / murmur style): 64 bits of state.
    let h1 = state.dedupeSalt[0] ^ 0x811c9dc5;
    let h2 = state.dedupeSalt[1] ^ 0x1b873593;
    for (let i = 0; i < password.length; i += 1) {
      const c = password.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x85ebca6b);
      h2 ^= h2 >>> 13;
    }
    return (h1 >>> 0).toString(16) + '.' + (h2 >>> 0).toString(16) + '.' + password.length;
  }

  // `fields` are the extra values of a registration form (registration-form.js `capture`); they
  // ride along with the login and become the proposal's extraFields once the user saves.
  // `usernameIsEmail` says the username came from the form's email field. The dedupe key covers
  // the field values too (fingerprinted like the password, never kept in plain text), so a
  // corrected retry of the same form within the dedupe window still asks again.
  function requestSavePrompt(url, username, password, state, sendMessage, now, fields, usernameIsEmail, evaluateLogin, currentPassword) {
    const at = typeof now === 'number' ? now : Date.now();
    const extras = Array.isArray(fields) && fields.length > 0 ? fields : null;
    const extrasKey = extras || usernameIsEmail === true
      ? '\u0000' + passwordFingerprint(state, JSON.stringify([extras, usernameIsEmail === true])) : '';
    const key = url + '\u0000' + username + '\u0000' + passwordFingerprint(state, password) + extrasKey;
    const last = state.lastLoginPrompt;
    if (last && last.key === key && at - last.at < PROMPT_DEDUPE_MS) return false;
    const entry = { key, at };
    state.lastLoginPrompt = entry;
    // Drop the entry once the prompt's lifetime is over. The identity check keeps a newer
    // submit's entry; unref lets a test runner exit without waiting for the timer.
    const timer = setTimeout(() => {
      if (state.lastLoginPrompt === entry) state.lastLoginPrompt = null;
    }, PROMPT_DEDUPE_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    const message = { type: 'requestPrompt', kind: 'saveLogin', url, username, password };
    if (evaluateLogin) message.evaluateLogin = true;
    if (currentPassword) message.currentPassword = currentPassword;
    if (extras) message.fields = extras;
    if (usernameIsEmail === true && username) message.usernameIsEmail = true;
    sendMessage(message, (response) => {
      // A reply that never came (the service worker restarted, the extension reloaded) sets
      // runtime.lastError; reading it is what stops Chrome logging "Unchecked runtime.lastError".
      // The missing response itself is handled below exactly as before: the entry is dropped so
      // the next submit retries.
      if (typeof chrome !== 'undefined' && chrome && chrome.runtime) void chrome.runtime.lastError;
      if (!response || response.type === 'error' || response.created === false) {
        if (state.lastLoginPrompt === entry) state.lastLoginPrompt = null;
      }
    });
    return true;
  }

  // `priority` is the detected candidate's own priority (1=link, 2=text, 3=QR, 4=manual key).
  // Offering counts as the dismissal: with no in-page banner there is nothing to re-show, so
  // `shouldShowTotpBanner`'s "an offered candidate suppresses only equal-or-weaker-priority
  // ones" rule stores the ACTUAL priority, not a hardcoded weakest value.
  function requestTotpPrompt(url, otpauthOrSecret, state, priority, sendMessage) {
    state.totpBannerDismissed = { priority };
    sendMessage({ type: 'requestPrompt', kind: 'saveTotp', url, otpauthOrSecret });
    return true;
  }

  // What the content script answers a popup's `{ type: 'queryTotpCandidate' }` request
  // with — the current page's strongest TOTP candidate (or null), so the popup's Add-2FA
  // section can prefill itself and reveal only when there is something to act on. Extracted
  // as its own (unguarded, exported) function — like requestTotpPrompt above —
  // since the chrome.runtime.onMessage listener that calls it lives inside the browser-only
  // wiring guard below and isn't reachable from tests without a full DOM/chrome stub.
  function buildTotpCandidateQueryResponse(root) {
    return detectTotpCandidateWithPriority(root);
  }

  // What the content script answers a popup's `{ type: 'queryNewPasswordField' }`
  // request with — whether this document currently has a field the popup could offer
  // to fill with a generated password. Exported (like buildTotpCandidateQueryResponse
  // above) so the classification is testable without a DOM.
  function buildNewPasswordFieldQueryResponse(root) {
    const hasNewPasswordField = findFillableFields(root).some((field) => field.kind === 'password' && field.isNewPassword);
    return { hasNewPasswordField };
  }

  // The mutation sweep serves two consumers with OPPOSITE frame rules: attaching icons must
  // happen in every frame — that is the whole feature — while the TOTP banner is top-frame
  // work. Built as an injectable factory so a test can prove which half is gated; wiring
  // these backwards is silent and a DOM-level test cannot see it.
  function buildMutationSweep(options) {
    const onAttachIcons = typeof options.onAttachIcons === 'function' ? options.onAttachIcons : () => {};
    const onScanForBanner = typeof options.onScanForBanner === 'function' ? options.onScanForBanner : () => {};
    const isTopFrame = options.isTopFrame;
    return function sweep() {
      try {
        onAttachIcons();
      } catch (error) {
        console.warn('MyPass: inline icon attach failed — ' + error.message);
      }
      if (isFeatureEnabledInFrame('totpBanner', isTopFrame)) {
        onScanForBanner();
      }
    };
  }

  // Guards the document-level 'load' listener added below against being attached more than
  // once. Real wiring calls observeTotpCandidates exactly once per frame, but nothing stops a
  // test — or a future caller — from calling it again, and a duplicate capture-phase listener
  // on `document` would silently double-schedule every image load forever. The listener bound
  // here closes over the FIRST observeTotpCandidates call's own `scheduleSweep` — a second
  // call's sweep/debounceTimer would simply never be reachable, hence the guard rather than
  // "just let it re-attach".
  let totpImageLoadListenerAttached = false;
  // The listener function itself, so teardownExtensionContext (below, in the browser-only
  // wiring) can remove exactly this listener and reset the flag when the extension context
  // dies — otherwise it would keep firing after an unpacked-extension reload orphans this
  // content script, re-running the sweep and re-injecting icons/banners into a dead page.
  let totpImageLoadListener = null;

  // onMutation defaults to a no-op so this stays callable from tests without a DOM;
  // the browser-only wiring below passes attachIcons so newly-inserted fields get an
  // icon on the same debounce that re-checks for TOTP candidates. The frame gating itself
  // lives in buildMutationSweep above, where it can be exercised with spies instead of a DOM.
  function observeTotpCandidates(state, onMutation, isTopFrame, offerSave) {
    const notifyMutation = typeof onMutation === 'function' ? onMutation : () => {};
    const mayOfferSave = typeof offerSave === 'function' ? offerSave : () => true;
    const sweep = buildMutationSweep({
      onAttachIcons: notifyMutation,
      onScanForBanner: () => {
        if (!mayOfferSave()) return;
        const detected = detectTotpCandidateWithPriority(document);
        if (shouldShowTotpBanner(detected, state)) {
          requestTotpPrompt(location.href, detected.candidate, state, detected.priority, sendRuntimeMessage);
        }
      },
      isTopFrame,
    });
    // With all_frames: true this now runs in EVERY frame, and not every frame holds an
    // HTML document. An SVG or XML document is an ordinary iframe target and has no
    // document.body at all, so MutationObserver.observe(undefined) would throw an
    // uncaught TypeError there — precisely the "errors on a page full of ad iframes"
    // failure this feature must not produce. Such a document has no fillable fields and
    // no banner to show, so there is nothing to watch for: return null rather than throw.
    // Callers treat the observer as optional.
    const body = (typeof document !== 'undefined' && document) ? document.body : null;
    if (!body) return null;
    let debounceTimer = null;
    const scheduleSweep = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(sweep, 400);
    };
    const observer = new MutationObserver(scheduleSweep);
    observer.observe(body, { childList: true, subtree: true });

    // A QR image that finishes loading after this sweep already ran — e.g. a slow network
    // image whose <img> node was already in the DOM at mutation time — is otherwise never
    // re-examined: nothing mutates again, so the MutationObserver above never fires for it.
    // 'load' does not bubble, so it must be caught in the capture phase on `document` rather
    // than on the image itself (which this code never has a direct reference to). Gated on
    // the same 'totpBanner' frame policy buildMutationSweep applies to onScanForBanner above:
    // QR rescans are top-frame-only work, same as the rest of the banner feature. Attached at
    // most once via the module-level flag above.
    if (!totpImageLoadListenerAttached && isFeatureEnabledInFrame('totpBanner', isTopFrame)) {
      totpImageLoadListenerAttached = true;
      totpImageLoadListener = (event) => {
        // A page-synthesized 'load' event must not evict the QR cache or force a sweep.
        if (!isTrustedActivation(event)) return;
        // A dead extension context (unpacked reload) must not re-run the sweep: with no
        // background service worker to answer it, attachIcons()/requestTotpPrompt() would
        // act on into a page nothing can ever service again. teardownExtensionContext
        // removes this listener once sendRuntimeMessage first observes the context is gone,
        // but this early-return also protects the gap before that first detection.
        if (!isExtensionContextAlive()) return;
        if (!event || !event.target || event.target.tagName !== 'IMG') return;
        // The just-finished load may be a same-URL, same-size refresh (a re-fetched
        // endpoint, an animated/refreshing QR) — decodeQrFromImage's cache would otherwise
        // hand back the stale verdict from before this load, defeating the whole point of
        // rescanning. Drop this image's cache entry so the upcoming sweep decodes fresh.
        forgetDecodedQr(event.target);
        scheduleSweep();
      };
      document.addEventListener('load', totpImageLoadListener, true);
    }
    return observer;
  }

  function setNativeValue(input, value) {
    // Write through the platform setter. Assigning `input.value` updates the DOM node
    // but a controlled field (React and similar) keeps its own tracker and paints the
    // empty string back, so the phone the user just saved never appears.
    const view = input.ownerDocument && input.ownerDocument.defaultView;
    const prototypes = view && { INPUT: view.HTMLInputElement, TEXTAREA: view.HTMLTextAreaElement };
    const constructor = prototypes && prototypes[input.tagName];
    const setter = constructor && Object.getOwnPropertyDescriptor(constructor.prototype, 'value');
    if (setter && setter.set) setter.set.call(input, value);
    else input.value = value;
    const EventCtor = (view && view.Event) || Event;
    input.dispatchEvent(new EventCtor('input', { bubbles: true }));
    input.dispatchEvent(new EventCtor('change', { bubbles: true }));
  }

  // Writes a one-time code into the field, or one character per box when `input` is the first box of
  // a split code. A lone single-character box takes nothing. Resolves to whether the code is there.
  function writeOneTimeCode(input, code, stillCurrent, { automatic = false } = {}) {
    const scope = input.getRootNode?.() || input.ownerDocument;
    if (!stillCurrent()) return Promise.resolve(false);
    if (shared.otpBoxes.groupOf(scope, input)) {
      return shared.otpBoxes.fill(scope, input, code, { stillCurrent, automatic });
    }
    if (shared.otpBoxes.isSingle(input)) return Promise.resolve(false);
    setNativeValue(input, code);
    return Promise.resolve(input.value === code);
  }

  function createAutofillOfferPage({
    document, location, edits, workerId, workerUrl, passkeyIsOpen, makeSheet, send, now = Date.now
  }) {
    const { isNativeSubmitControl, offerSubmitDestination, maybeSubmitFilledLogin } = shared.autofillSettings;
    const { findAutofillOfferFields, isControlOnPage, isRegistrationActionText } = shared.formDetection;
    let attempted = false;
    let offersEnabled = true;
    let active = null;
    let observer = null;
    const revealEvents = ['transitionend', 'animationend'];
    const revealAttributes = ['class', 'style', 'hidden', 'open', 'inert', 'aria-hidden', 'aria-expanded', 'data-state'];
    let cancelSweep = null;
    const sheet = makeSheet(act);

    function findTarget(pageUrl) {
      const fields = findAutofillOfferFields(document);
      if (!fields || edits.has(fields.form)) return null;
      const submits = Array.from(document.querySelectorAll('input, button')).filter((control) =>
        control.form === fields.form && isNativeSubmitControl(control) && isControlOnPage(control)
      );
      if (submits.length !== 1) return null;
      const [submit] = submits;
      const label = [submit.textContent, submit.value, submit.getAttribute('aria-label'), submit.getAttribute('title')];
      const formHint = [fields.form.id, typeof fields.form.getAttribute === 'function' && fields.form.getAttribute('name')];
      if ([...label, ...formHint].some(isRegistrationActionText)) return null;
      const destination = offerSubmitDestination(fields.form, submit, pageUrl);
      if (destination?.method !== 'post') return null;
      return { ...fields, submit, destination };
    }

    function fieldControls({ usernameInput, passwordInput, otpInput }) {
      return [usernameInput, passwordInput, otpInput].filter(Boolean);
    }

    function stillEligible(attempt, written, requireVisible = true) {
      if (active !== attempt || (requireVisible && document.hidden)
        || passkeyIsOpen() || location.href !== attempt.pageUrl
        || now() >= attempt.deadlineMs) return false;
      const current = findTarget(attempt.pageUrl);
      if (!current) return false;
      const { target } = attempt;
      return ['form', 'usernameInput', 'passwordInput', 'otpInput', 'ambiguousOtp', 'submit'].every((key) => target[key] === current[key])
        && ['action', 'target', 'method'].every((key) => target.destination?.[key] === current.destination?.[key])
        && fieldControls(target).every((node) => node.value === (written?.get(node) ?? ''));
    }

    async function sendSafely(message) {
      try {
        return await send(message);
      } catch {
        return null;
      }
    }

    function stopObserving() {
      for (const type of revealEvents) document.removeEventListener(type, onReveal, true);
      observer?.disconnect();
      observer = null;
      cancelSweep?.();
      cancelSweep = null;
    }

    function retire(notify = true) {
      attempted = true;
      const attempt = active;
      active = null;
      stopObserving();
      clearTimeout(attempt?.waitTimer);
      if (!attempt?.sheetId) return;
      sheet.dismiss({ sheetId: attempt.sheetId });
      if (notify) void sendSafely({ type: 'autofillOfferAction', sheetId: attempt.sheetId, action: 'unavailable' });
    }

    function sweep() {
      if (active && active.phase !== 'applying') {
        const requireVisible = active.phase !== 'looking' && active.phase !== 'waiting';
        if (!stillEligible(active, undefined, requireVisible)) retire();
      }
      if (attempted || !offersEnabled || document.hidden || passkeyIsOpen()) return;
      const pageUrl = location.href;
      const target = findTarget(pageUrl);
      if (!target || fieldControls(target).some((node) => node.value !== '')) return;
      attempted = true;
      stopObserving();
      const attempt = { pageUrl, target, deadlineMs: Infinity };
      active = attempt;
      observeAttributes([
        ...revealAttributes, 'id', 'name', 'aria-label', 'aria-labelledby', 'title', 'placeholder',
        'type', 'form', 'disabled', 'readonly', 'autocomplete', 'inputmode', 'maxlength',
        'action', 'formaction', 'target', 'formtarget', 'method', 'formmethod', 'value', 'href'
      ], (records) => {
        const controls = 'form, input, textarea, button, fieldset, base';
        if (!cancelSweep && records.some(({ target }) => target.matches(controls) || target.querySelector(controls))) {
          scheduleSweep();
        }
      });
      request(attempt);
    }

    function scheduleSweep() {
      if (cancelSweep) return;
      const run = () => {
        cancelSweep = null;
        sweep();
      };
      const view = document.defaultView;
      if (typeof view?.requestAnimationFrame === 'function') {
        const frame = view.requestAnimationFrame(run);
        cancelSweep = () => view.cancelAnimationFrame(frame);
      } else {
        const timer = setTimeout(run, 16);
        cancelSweep = () => clearTimeout(timer);
      }
    }

    function observeAttributes(attributeFilter, callback) {
      const Observer = document.defaultView?.MutationObserver;
      if (!Observer || !document.documentElement) return;
      observer = new Observer(callback);
      observer.observe(document.documentElement, { subtree: true, attributeFilter });
    }

    function affectsDiscovery(node) {
      const selector = 'form, input[type="password"]';
      return node.matches?.(selector) || node.querySelector?.(selector);
    }

    function onReveal(event) {
      if (!cancelSweep && event.isTrusted === true && affectsDiscovery(event.target)) scheduleSweep();
    }

    function setOfferPreference(enabled) {
      offersEnabled = enabled !== false;
      if (!offersEnabled) {
        if (active) retire();
        else stopObserving();
      } else if (!attempted && !observer) {
        // CSS-only modals can reveal an existing form without adding any nodes.
        observeAttributes(revealAttributes, scheduleSweep);
        for (const type of revealEvents) document.addEventListener(type, onReveal, true);
      }
    }

    function request(attempt, retry = false) {
      attempt.phase = 'looking';
      void sendSafely({ type: 'autofillOfferRequest' }).then((response) => {
        if (active !== attempt || response?.type === 'autofillOfferShown') return;
        if (!retry && response?.type === 'autofillOfferNotNow') {
          const waitMs = 60_000;
          attempt.phase = 'waiting';
          attempt.deadlineMs = now() + waitMs;
          attempt.waitTimer = setTimeout(() => retire(false), waitMs);
          retryIfAvailable();
        } else {
          retire(false);
        }
      });
    }

    function retryIfAvailable() {
      const attempt = active;
      if (attempt?.phase !== 'waiting' || document.hidden || !document.hasFocus()) return;
      if (stillEligible(attempt)) request(attempt, true);
      else retire();
    }

    function onAvailability(event) {
      if (event.isTrusted !== true) return;
      if (active?.phase === 'waiting') retryIfAvailable();
      else sweep();
    }

    async function act(message) {
      const attempt = active;
      if (!attempt?.sheetId || attempt.sheetId !== message.sheetId) return;
      if (message.action === 'dismiss' || message.action === 'unavailable') {
        retire(false);
        return sendSafely(message);
      }
      if (attempt.phase !== 'shown' || !stillEligible(attempt)) {
        retire();
        return;
      }
      if (message.action === 'never') attempt.phase = 'optingOut';
      else if (message.action === 'signIn') attempt.phase = 'signingIn';
      else return;
      // The exact controls came from the first eligibility scan and were just
      // revalidated after the card handled the trusted activation.
      const response = await sendSafely(message);
      if (active === attempt) {
        if (message.action === 'never') {
          if (response?.type === 'autofillOfferNeverSaved') retire(false);
        } else if (response?.type !== 'autofillOfferFillSent') {
          retire(false);
        }
      }
      return response;
    }

    function applyFill(message) {
      const attempt = active;
      if (!attempt || attempt.phase !== 'signingIn' || attempt.sheetId !== message.autofillOfferId
        || attempt.pageUrl !== message.url) return;
      attempt.phase = 'applying';
      try {
        if (typeof message.password !== 'string' || !message.password || !stillEligible(attempt)) return;
        const { usernameInput, passwordInput, otpInput } = attempt.target;
        const written = new Map();
        for (const [node, value] of [
          [usernameInput, message.username], [passwordInput, message.password], [otpInput, message.totp]
        ]) {
          if (!node || typeof value !== 'string' || !value) continue;
          if (!stillEligible(attempt, written) || shared.formDetection.isLiveCardField(node)) return;
          setNativeValue(node, value);
          written.set(node, value);
        }
        const result = { passwordWritten: written.has(passwordInput) && passwordInput.value === message.password && !written.has(otpInput) };
        if (!attempt.target.ambiguousOtp && (!otpInput || written.has(otpInput)) && stillEligible(attempt, written)) {
          maybeSubmitFilledLogin(passwordInput, null, written.has(passwordInput), null, {
            ...attempt.target, pageUrl: attempt.pageUrl
          });
        }
        return result;
      } finally {
        if (active === attempt) retire(false);
      }
    }

    function handleMessage(message, sender, beforeMount) {
      if (sender?.id !== workerId || sender.tab || sender.url !== workerUrl) return;
      if (message.type === 'autofillOfferDismiss') {
        if (active && (!active.sheetId || active.sheetId === message.sheetId)) retire(false);
        return;
      }
      if (message.type === 'applyFill') {
        return applyFill(message);
      }
      const { sheetId, deadlineMs } = message;
      const attempt = active;
      const unavailable = { type: 'autofillOfferUnavailable', sheetId };
      if (attempt?.phase !== 'looking' || typeof sheetId !== 'string' || !sheetId
        || message.pageUrl !== attempt.pageUrl || message.origin !== location.origin) return unavailable;
      if (!Number.isFinite(deadlineMs) || now() >= deadlineMs || !stillEligible(attempt)) {
        retire(false);
        return unavailable;
      }
      clearTimeout(attempt.waitTimer);
      attempt.waitTimer = undefined;
      Object.assign(attempt, { sheetId, deadlineMs, phase: 'shown' });
      if (sheet.show(message, () => {
        beforeMount?.();
        // Restoring page focus can synchronously change the route or the form.
        if (active === attempt && !stillEligible(attempt)) retire(false);
      })) return { type: 'autofillOfferShown', sheetId };
      if (active === attempt) retire(false);
      return unavailable;
    }

    function routeChanged() {
      if (active && active.pageUrl !== location.href) retire();
    }

    function onInput(event) {
      if (event.isTrusted === true && active && edits.has(active.target.form)) retire();
    }

    function dispose() {
      retire(false);
      sheet.dispose();
      edits.stop();
    }

    return {
      sweep, setOfferPreference, retire, routeChanged, onInput, onAvailability, handleMessage, dispose,
      isOpen: () => active?.phase === 'shown'
    };
  }

  function createSocialSaveCardPage({
    window, document, location, readObservation, send, sheet, workerId, workerUrl, higherPriorityOpen, now = Date.now
  }) {
    const { httpsHost, sameObservation, isProvider, isClickId, matchesSaveCardTrigger,
      SAVE_CARD_CLICK_MS } = shared.socialSignIn;
    const navigationStart = window.performance.timeOrigin;
    let pageUrl = location.href;
    let landingPending = true;
    let started = false;
    let disposed = false;
    let click = null;
    let trigger = null;
    let inFlight = null;
    let mountedId = null;
    const seenCards = new Set();

    function dismissMounted(reason) {
      if (mountedId === null) return;
      const cardId = mountedId;
      if (reason !== 'locked') mountedId = null;
      sheet.dismiss({ cardId, ...(reason === 'locked' && { reason }) });
    }

    function resetTriggers() {
      landingPending = false;
      click = null;
      trigger = null;
      dismissMounted();
    }

    function checkRoute() {
      if (location.href === pageUrl) return;
      pageUrl = location.href;
      resetTriggers();
    }

    function liveTrigger() {
      checkRoute();
      if (trigger && !recent(trigger.startedAt)) trigger = null;
      return trigger;
    }

    function recent(at) {
      const age = now() - at;
      return age >= 0 && age <= SAVE_CARD_CLICK_MS;
    }

    function matchesObservation(observation, current) {
      return matchesSaveCardTrigger(observation, current.constraint, now());
    }

    async function requestIfReady() {
      const current = liveTrigger();
      if (!current?.pending || document.hidden || inFlight) return;
      current.pending = false;
      inFlight = { trigger: current };
      try {
        const observation = await readObservation(httpsHost(pageUrl));
        if (liveTrigger() !== current) return;
        if (document.hidden) {
          current.pending = true;
          return;
        }
        if (!matchesObservation(observation, current)) return;
        inFlight.observation = observation;
        await send({ type: 'socialSaveCardRequest', trigger: current.constraint, observation });
      } catch {
        // A failed storage read or send leaves the toolbar fallback available.
      } finally {
        inFlight = null;
        if (!disposed) void requestIfReady();
      }
    }

    function noteProviderClick(message, clickedAt) {
      checkRoute();
      if (disposed || !started || document.hidden || message?.source !== 'click' || message.pageUrl !== pageUrl
        || !isProvider(message.provider) || !isClickId(message.clickId) || !Number.isFinite(clickedAt)) return;
      // An earlier request can still be in the worker when the new click is recorded.
      // Wait for this click's return before accepting another show on the same document.
      trigger = null;
      click = { provider: message.provider, clickId: message.clickId, clickedAt, departed: false };
    }

    function queueWakeUp(current) {
      if (!current) return;
      current.pending = true;
      void requestIfReady();
    }

    function noteObservationChanged(host) {
      if (host === httpsHost(location.href)) queueWakeUp(liveTrigger());
    }

    function onDeparture(event) {
      if (event.isTrusted !== true) return;
      checkRoute();
      if (click) click.departed = true;
    }

    function onActivation(event) {
      if (event.isTrusted !== true || document.hidden) return;
      checkRoute();
      if (landingPending) armLanding();
      if (click?.departed) {
        const { provider, clickId, clickedAt } = click;
        if (recent(clickedAt)) {
          trigger = { startedAt: clickedAt, constraint: { provider, clickId, clickedAt }, pending: true };
        }
        click = null;
      }
      void requestIfReady();
    }

    function onVisibility(event) {
      if (document.hidden) onDeparture(event);
      else onActivation(event);
    }

    function onRoute(event) {
      if (event.isTrusted === true) checkRoute();
    }

    function onPageHide(event) {
      if (event.isTrusted === true) resetTriggers();
    }

    const events = [
      [window, 'blur', onDeparture],
      [window, 'focus', onActivation],
      [document, 'visibilitychange', onVisibility],
      [window, 'pagehide', onPageHide],
      [window, 'popstate', onRoute],
      [window, 'hashchange', onRoute],
      [window.navigation, 'currententrychange', onRoute]
    ];

    function armLanding() {
      landingPending = false;
      trigger = { startedAt: navigationStart, constraint: { navigationStart }, pending: true };
    }

    function start() {
      if (disposed || started || !httpsHost(pageUrl)) return;
      started = true;
      for (const [target, type, listener] of events) target?.addEventListener(type, listener);
      checkRoute();
      if (!document.hidden && landingPending) {
        armLanding();
        void requestIfReady();
      }
    }

    function handleMessage(message, sender) {
      if (disposed || !started || sender?.id !== workerId || sender.tab || sender.url !== workerUrl) return;
      const current = liveTrigger();
      const samePage = message.pageUrl === pageUrl && message.origin === location.origin;
      if (message.type === 'socialSaveCardDismiss') {
        if (message.cardId === mountedId) dismissMounted(message.reason);
      } else if (message.type === 'socialSaveCardRetry' && samePage) {
        queueWakeUp(current);
      } else if (message.type === 'socialSaveCardShow' && samePage && current && inFlight?.trigger === current
        && sameObservation(message.observation, inFlight.observation)
        && matchesObservation(message.observation, current) && message.provider === message.observation.provider
        && typeof message.cardId === 'string' && message.cardId && !seenCards.has(message.cardId)
        && message.host === httpsHost(pageUrl)
        && Number.isFinite(message.deadlineMs) && now() < message.deadlineMs) {
        if (document.hidden) {
          // Keep the trigger, then reread the observation on the next visible attempt.
          current.pending = true;
          return;
        }
        if (higherPriorityOpen() || !sheet.show(message)) return;
        mountedId = message.cardId;
        seenCards.add(mountedId);
        return { type: 'socialSaveCardMounted', cardId: mountedId };
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      resetTriggers();
      sheet.dispose();
      for (const [target, type, listener] of events) target?.removeEventListener(type, listener);
    }

    return {
      start, noteProviderClick, noteObservationChanged, handleMessage, dispose, preempt: dismissMounted,
      isOpen: () => mountedId !== null && sheet.isOpen?.() === true
    };
  }

  // The page side of the card save sheet. The worker decides whether this document is a landing
  // after a checkout (background.js requestCardSave). The page asks on load, on every URL change,
  // when it becomes visible or focused and on a worker retry, one request at a time. A route is
  // origin plus path: a query or fragment rewrite keeps a mounted card.
  const CARD_SAVE_ACTIVATION_INTERVAL_MS = 30_000;

  // The card features stay off until a storage read or change reports the card switch: a failed
  // read must not fall back to the default, which turns cards on.
  function createCardSettingsGate(normalize) {
    let showCards = false;
    return {
      failed() { showCards = false; },
      read(value) { showCards = normalize(value).showCards === true; },
      on: () => showCards
    };
  }

  function createCardSavePage({
    window, document, location, send, sheet, workerId, workerUrl, higherPriorityOpen, now = Date.now
  }) {
    const { pathKey } = shared.paymentCard;
    let lastActivationEnd = -Infinity;
    let lastRequestEnd = -Infinity;
    let needsRetry = false;
    let retryTimer;
    let pageUrl = location.href;
    let pageActive = true;
    let started = false;
    let disposed = false;
    let inFlight = false;
    let queued = null;
    let mountedId = null;
    const seenCards = new Set();

    function dismissMounted(reason) {
      if (mountedId === null) return;
      const cardId = mountedId;
      mountedId = null;
      sheet.dismiss({ cardId, ...(reason === 'locked' && { reason }) });
    }

    function checkRoute() {
      if (location.href === pageUrl) return;
      const changedPath = pathKey(pageUrl) !== pathKey(location.href);
      const preserveThrottle = needsRetry && !changedPath;
      pageUrl = location.href;
      // The wake stays pending until a request actually starts. A query or fragment rewrite
      // updates the URL of a pending retry while keeping its throttle window.
      needsRetry = true;
      queued = null;
      if (changedPath) dismissMounted();
      return { preserveThrottle };
    }

    function clearRetryTimer() {
      if (retryTimer === undefined) return;
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
    }

    async function ask(trigger = 'immediate') {
      if (disposed || !started || !pageActive || document.hidden) return;
      if (inFlight) {
        if (queued !== 'immediate') queued = trigger;
        return;
      }
      clearRetryTimer();
      needsRetry = false;
      inFlight = true;
      try {
        await send({ type: 'cardSaveRequest', url: location.href });
      } catch {
        // A lost worker connection leaves the next trigger to ask again.
      } finally {
        inFlight = false;
        lastRequestEnd = now();
        if (trigger === 'activation') lastActivationEnd = lastRequestEnd;
        const next = queued;
        queued = null;
        if (next === 'immediate') void ask();
        else if (next === 'activation' || needsRetry) activate();
      }
    }

    function onRoute(event) {
      if (event.isTrusted !== true) return;
      const route = checkRoute();
      if (!route) return;
      if (route.preserveThrottle) activate();
      else void ask();
    }

    // A refused show or a deferred route request keeps one trailing activation pending.
    // The worker rechecks the live capture when the interval ends.
    function activate() {
      if (disposed || !started) return;
      checkRoute();
      if (!pageActive || document.hidden) return;
      const lastAttempt = needsRetry ? lastRequestEnd : lastActivationEnd;
      const wait = lastAttempt + CARD_SAVE_ACTIVATION_INTERVAL_MS - now();
      if (wait <= 0) {
        void ask('activation');
      } else if (needsRetry && !inFlight && retryTimer === undefined) {
        retryTimer = window.setTimeout(() => {
          retryTimer = undefined;
          if (needsRetry) activate();
        }, wait);
      }
    }

    function onActivation(event) {
      if (event.isTrusted !== true) return;
      if (document.hidden) clearRetryTimer();
      activate();
    }

    function onPageHide(event) {
      if (event.isTrusted !== true) return;
      pageActive = false;
      clearRetryTimer();
    }

    function onPageShow(event) {
      if (event.isTrusted !== true) return;
      pageActive = true;
      if (needsRetry || location.href !== pageUrl) activate();
    }

    const events = [
      [window, 'focus', onActivation],
      [document, 'visibilitychange', onActivation],
      [window, 'pagehide', onPageHide],
      [window, 'pageshow', onPageShow],
      [window, 'popstate', onRoute],
      [window, 'hashchange', onRoute],
      [window.navigation, 'currententrychange', onRoute]
    ];

    function start() {
      if (disposed || started || !pathKey(pageUrl)) return;
      started = true;
      for (const [target, type, listener] of events) target?.addEventListener(type, listener);
      void ask();
    }

    function handleMessage(message, sender) {
      if (disposed || !started || sender?.id !== workerId || sender.tab || sender.url !== workerUrl) return;
      checkRoute();
      const samePage = message.pageUrl === location.href && message.origin === location.origin;
      if (message.type === 'cardSaveDismiss') {
        if (message.cardId === mountedId) dismissMounted(message.reason);
      } else if (message.type === 'cardSaveRetry' && samePage) {
        needsRetry = true;
        void ask();
      } else if (message.type === 'cardSaveShow' && samePage && typeof message.cardId === 'string' && message.cardId
        && !seenCards.has(message.cardId) && Number.isFinite(message.deadlineMs)
        && Number.isFinite(message.captureDeadlineMs) && now() < Math.min(message.deadlineMs, message.captureDeadlineMs)) {
        if (!pageActive || document.hidden || higherPriorityOpen()) {
          needsRetry = true;
          if (!inFlight) activate();
          return;
        }
        const { cardId, brand, last4, expiry, deadlineMs } = message;
        if (!sheet.show({ cardId, brand, last4, expiry, deadlineMs })) return;
        clearRetryTimer();
        needsRetry = false;
        mountedId = cardId;
        seenCards.add(cardId);
        return { type: 'cardSaveMounted', cardId };
      }
    }

    // A higher-priority sheet closes the card; the sheet tells the worker it was pushed aside.
    function preempt() {
      if (mountedId === null) return;
      mountedId = null;
      sheet.close();
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      clearRetryTimer();
      mountedId = null;
      sheet.dispose();
      for (const [target, type, listener] of events) target?.removeEventListener(type, listener);
    }

    return { start, handleMessage, preempt, dispose, isOpen: () => mountedId !== null && sheet.isOpen() === true };
  }

  // The password fields this script has seen, so a field a show-password toggle turned into
  // type=text still counts as a password while it holds the password typed into it (for the
  // confirm fill and for the save on submit; registration-form.js `createPasswordMemory`).
  const passwordFieldMemory = shared.registrationForm.createPasswordMemory({
    isCardField: (node) => shared.formDetection.isLiveCardField(node, document),
    cardNodes: (root) => shared.formDetection.checkoutCardNodes(root),
  });
  const passwordMemory = { wasPassword: passwordFieldMemory.wasPassword };
  const loginPasswordMemory = { wasPassword: passwordFieldMemory.wasPasswordControl };

  // `cardNodes` is the sweep's live checkout set when the caller already has one.
  function rememberPasswordFields(root, cardNodes) {
    passwordFieldMemory.observeAll(root, cardNodes);
  }

  // A generated password goes into the field it was generated for and into the confirm or repeat
  // field of the same form (registration-form.js `newPasswordTargets`), so the two always match.
  // Only fields really on the page are chosen (form-detection.js `isControlOnPage`: no field moved
  // off-screen or clipped to a pixel). Every write runs the page's input and change handlers,
  // which may hide, retype, detach or move the next field, so each target is checked again right
  // before its own write: still connected, on the page, a password field (or one revealed by a
  // show toggle, `options.wasPassword`), in the same <form> and still in the generated field's
  // group. Returns the fields written.
  function fillGeneratedPassword(doc, input, password, setValue, options) {
    const registration = shared.registrationForm;
    const opts = { ...passwordMemory, ...(options || {}) };
    if (typeof opts.isVisible !== 'function') opts.isVisible = shared.formDetection.isControlOnPage;
    const targets = registration.newPasswordTargets(doc, input, opts);
    const formAtSelection = new Map(targets.map((node) => [node, node.form || null]));
    // The field the user generated for may be a plain text field the generator was offered on;
    // it only has to stay what it was.
    const inputWasPassword = registration.isPasswordLike(input, opts);
    const stillTarget = (node) => node.isConnected !== false
      && (node.form || null) === formAtSelection.get(node)
      && opts.isVisible(node)
      && (registration.isPasswordLike(node, opts) || (node === input && !inputWasPassword))
      && registration.newPasswordTargets(doc, input, opts).includes(node);
    const written = [];
    for (const node of targets) {
      if (!stillTarget(node) || shared.formDetection.isLiveCardField(node, doc)) continue;
      setValue(node, password);
      written.push(node);
    }
    return written;
  }

  // What a sign-up submit would save, read at the moment of the submit: `{ captured, watch }`,
  // where `captured` is registration-form.js `capture` (the login and the form's other values)
  // and `watch` the nodes whose disappearance shows the submit worked (the password fields and
  // the <form> element, if any). Null when `node` is in no sign-up form with a new password.
  // `options` are `formFor`'s (wasPassword, isVisible).
  function snapshotRegistration(doc, node, submitter, options) {
    const formOptions = { ...(options || {}) };
    if (submitter) formOptions.submitter = submitter;
    const form = shared.registrationForm.formFor(doc, node, formOptions);
    if (!form || !form.newPassword) return null;
    const captured = shared.registrationForm.capture(form);
    if (!captured) return null;
    const watch = (form.passwords && form.passwords.length ? form.passwords : [form.newPassword]).slice();
    if (form.owner && form.owner.nodeType === 1) watch.push(form.owner);
    return { captured, watch };
  }

  // How long a submit waits for the page to show it worked, and how often it looks.
  const SUBMIT_EVIDENCE_MS = 5000;
  const SUBMIT_POLL_MS = 250;

  // Turns the page's events into "the user submitted a sign-up form, and it worked" and calls
  // `propose(captured, url)` for it (the password is read only on a trusted submit, and sent only
  // from `propose`, so never on a fill or a keystroke). The submit-like actions, each a trusted
  // user action (`isUserSubmit`):
  //   - the `submit` event of a <form> (fires only after the browser's validation passed);
  //   - a click on a script-driven "Sign up" control (no form, or not a submit control), and a
  //     click on a native submit button whose default the page cancels: single-page apps often
  //     prevent it and post the form themselves, so no `submit` event ever fires. The check
  //     runs after the click was handled (`defer`): by then a native submit has fired its
  //     event, which is the one that counts;
  //   - Enter in a field: a form-less group never submits natively, so Enter is its submit; in a
  //     <form> it counts only when no `submit` followed and the page took the key itself.
  // Each takes a `snapshot` at once (the values as submitted: a success view may clear them), but
  // a snapshot is proposed only on evidence that the page acted on the submit within
  // SUBMIT_EVIDENCE_MS: the URL changed (a navigation, pushState/replaceState, popstate or
  // hashchange; a content script cannot hook the page's history calls, so `getUrl` is compared on
  // every poll and `onUrlChange` checks at once), the page is being left (`onPageHide`), or a
  // watched node (a password field, the <form>) was detached or hidden (`isShown`). A form that
  // stays as it was at an unchanged URL only showed validation errors: the snapshot is dropped.
  // A native submit the page does not cancel navigates, so it is proposed right away, before the
  // page unloads. A click or Enter that the browser's validation stopped asks nothing. A newer
  // snapshot of the same form replaces the pending one.
  function createRegistrationSubmitWatcher(deps) {
    const { isUserSubmit: isUser, defer, snapshot, propose, getUrl, isShown, setTimer, clearTimer } = deps;
    const NOT_TEXT = new Set(['button', 'submit', 'image', 'reset', 'checkbox', 'radio', 'file', 'range', 'color']);
    const pending = new Set();
    let submits = 0;

    function settle(entry, accept) {
      if (!pending.delete(entry)) return;
      if (entry.timer !== null) clearTimer(entry.timer);
      entry.timer = null;
      if (accept) propose(entry.taken.captured, entry.url);
    }
    function worked(entry) {
      if (getUrl() !== entry.url) return true;
      return entry.taken.watch.some((node) => !node || node.isConnected === false || !isShown(node));
    }
    function poll(entry) {
      entry.timer = null;
      if (!pending.has(entry)) return;
      if (worked(entry)) {
        settle(entry, true);
        return;
      }
      entry.waited += SUBMIT_POLL_MS;
      if (entry.waited >= SUBMIT_EVIDENCE_MS) {
        settle(entry, false);
        return;
      }
      entry.timer = setTimer(() => poll(entry), SUBMIT_POLL_MS);
    }
    function hold(taken) {
      if (!taken) return null;
      for (const other of Array.from(pending)) {
        if (other.taken.watch[0] === taken.watch[0]) settle(other, false);
      }
      const entry = { taken, url: getUrl(), waited: 0, timer: null };
      pending.add(entry);
      entry.timer = setTimer(() => poll(entry), SUBMIT_POLL_MS);
      return entry;
    }
    function onSubmit(event) {
      submits += 1;
      if (!isUser(event)) return;
      const entry = hold(snapshot(event.target, event.submitter || null));
      if (!entry) return;
      defer(() => {
        if (!event.defaultPrevented) settle(entry, true);
      });
    }
    function onClick(event) {
      if (!isUser(event)) return;
      const control = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('button, input[type="submit"], input[type="button"], input[type="image"], [role="button"]') : null;
      if (!control) return;
      if (shared.registrationForm.isScriptSubmitControl(control)) {
        hold(snapshot(control, control));
        return;
      }
      if (!shared.registrationForm.isNativeSubmitControl(control)) return;
      const before = submits;
      const taken = snapshot(control, control);
      if (!taken) return;
      defer(() => {
        if (submits === before && event.defaultPrevented) hold(taken);
      });
    }
    function onKeydown(event) {
      if (event.key !== 'Enter' || event.isComposing || !isUser(event)) return;
      const field = event.target;
      if (!field || field.tagName !== 'INPUT') return;
      if (NOT_TEXT.has(String(field.getAttribute('type') || '').toLowerCase())) return;
      const before = submits;
      const taken = snapshot(field, null);
      if (!taken) return;
      defer(() => {
        if (submits !== before) return;
        if (field.form && !event.defaultPrevented) return;
        hold(taken);
      });
    }
    function onUrlChange() {
      for (const entry of Array.from(pending)) {
        if (worked(entry)) settle(entry, true);
      }
    }
    function onPageHide() {
      for (const entry of Array.from(pending)) settle(entry, true);
    }
    return { onSubmit, onClick, onKeydown, onUrlChange, onPageHide };
  }

  // A short note after a generated password went into a sign-up form: MyPass will offer to save
  // the login once the user submits it (nothing is sent before). One at a time, bottom right, in a
  // closed shadow root so the page cannot read or restyle it, gone after a few seconds or on its
  // close button. `options.text` and `options.closeLabel` are the localized strings.
  const SAVE_HINT_MS = 6000;
  const SAVE_HINT_STYLE = ':host{all:initial}'
    + '.hint{display:flex;align-items:center;gap:8px;max-width:320px;padding:10px 12px;border-radius:10px;'
    + 'background:#1c1c1e;color:#fff;font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;'
    + 'box-shadow:0 6px 24px rgba(0,0,0,.25)}'
    + '.close{all:unset;cursor:pointer;padding:0 4px;font-size:16px;line-height:1;color:#c7c7cc}'
    + '.close:focus-visible{outline:2px solid #0a84ff;border-radius:4px}';

  function showSaveHintToast(doc, options) {
    const opts = options || {};
    for (const old of doc.querySelectorAll('[data-mypass-save-hint]')) old.remove();
    const { host, shadow } = buildShadowHost(doc, 'data-mypass-save-hint', SAVE_HINT_STYLE);
    host.style.setProperty('right', '16px', 'important');
    host.style.setProperty('bottom', '16px', 'important');
    const box = doc.createElement('div');
    box.setAttribute('class', 'hint');
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    const text = doc.createElement('span');
    text.textContent = opts.text || '';
    box.appendChild(text);
    const close = doc.createElement('button');
    close.setAttribute('type', 'button');
    close.setAttribute('class', 'close');
    close.setAttribute('aria-label', opts.closeLabel || '');
    close.textContent = '\u00d7';
    close.addEventListener('click', trustedClickHandler(() => host.remove()));
    box.appendChild(close);
    shadow.appendChild(box);
    (doc.body || doc.documentElement).appendChild(host);
    const later = opts.setTimeout || setTimeout;
    later(() => host.remove(), SAVE_HINT_MS);
    return host;
  }

  // Built from DOM nodes rather than an innerHTML string: sites that enforce the
  // require-trusted-types-for 'script' CSP directive throw on any innerHTML assignment,
  // and those are exactly the sites this feature most needs to work on.
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // Upright green key silhouette from icons/icon128.png, retaining the round head,
  // high-set hole, and right-facing teeth at small sizes. A DOM-built path works with
  // Trusted Types and does not expose a chrome-extension asset URL to the page.
  const KEY_ICON_PATH_D =
    'M20 60.5a30 30 0 1 1 24 0V66l6 7-7 7 7 8-7 7 7 9-15 17q-3 3-6 0l-7-7q-2-2-2-6Z' +
    'M32 13a8 8 0 1 0 0 16a8 8 0 1 0 0-16Z';

  function buildKeyGlyph(doc) {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 64 128');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('d', KEY_ICON_PATH_D);
    svg.appendChild(path);
    return svg;
  }

  const ICON_HOST_STYLE =
    ':host{all:initial}' +
    'button{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;' +
    'justify-content:center;width:100%;height:100%;border-radius:6px;color:#73b359;}' +
    'svg{display:block;flex:none;max-height:calc(100% - 4px);pointer-events:none;}' +
    'button:hover{background:rgba(115,179,89,0.14);}' +
    'button:focus-visible{outline:2px solid #007aff;outline-offset:1px;background:rgba(115,179,89,0.14);}' +
    '@media(prefers-color-scheme:dark){button:hover{background:rgba(115,179,89,0.24);}}' +
    '@media(forced-colors:active){button{color:ButtonText;}' +
    'button:hover{color:HighlightText;background:Highlight;}button:focus-visible{outline-color:Highlight;}}';

  // The panel is a list surface, not a 20x20 glyph button, so it needs its own stylesheet:
  // handing it ICON_HOST_STYLE rendered every row as a 20x20 box with overflowing text on a
  // fully transparent host. Deliberately the same restrained language as popup.html — system
  // font, #fff on a #d2d2d7 hairline, 8px radius, #f5f5f7 hover, #007aff for the one action.
  const PANEL_HOST_STYLE =
    ':host{all:initial}' +
    '.panel{box-sizing:border-box;min-width:220px;max-width:320px;padding:4px;' +
    'background:#ffffff;color:#1d1d1f;border:1px solid #d2d2d7;border-radius:8px;' +
    'box-shadow:0 4px 16px rgba(0,0,0,0.18);' +
    "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;" +
    'line-height:1.35;max-height:var(--mypass-panel-max-height,70vh);overflow-y:auto;}' +
    // A card row's summary is CSS generated content (buildPanelContent).
    '[data-label]::before{content:attr(data-label);}' +
    '.row{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:8px;' +
    'width:100%;padding:7px 10px;border-radius:6px;cursor:pointer;text-align:left;' +
    'color:#1d1d1f;overflow:hidden;}' +
    '.row:hover,.row:focus-visible{background:#f5f5f7;}' +
    '.avatar{flex-shrink:0;width:28px;height:28px;border-radius:7px;' +
    'display:flex;align-items:center;justify-content:center;}' +
    '.avatar span{color:#ffffff;font-size:13px;font-weight:600;line-height:1;}' +
    '.entry-text{min-width:0;flex:1 1 auto;overflow:hidden;}' +
    '.entry-title{font-size:13px;font-weight:600;line-height:1.3;' +
    'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
    '.entry-username{font-size:11px;color:#6e6e73;line-height:1.25;margin-top:1px;' +
    'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
    '.social-sign-in-mark{flex:none;width:18px;height:18px;border-radius:5px;display:inline-flex;' +
    'align-items:center;justify-content:center;font-size:11px;font-weight:700;color:#fff;}' +
    '.ring{flex-shrink:0;width:18px;height:18px;}' +
    '.row-wrap{display:flex;align-items:center;gap:2px;}' +
    '.row-wrap .row{flex:1 1 auto;min-width:0;}' +
    '.row-more{all:unset;box-sizing:border-box;flex-shrink:0;padding:4px 8px;border-radius:6px;' +
    'cursor:pointer;color:#007aff;font-size:11px;white-space:nowrap;}' +
    '.row-more:hover,.row-more:focus-visible{background:#f5f5f7;}' +
    '.section{padding:6px 10px 2px;color:#6e6e73;font-size:11px;font-weight:600;}' +
    '.ring svg{display:block;width:100%;height:100%;}' +
    '.ring-track{stroke:#d2d2d7;}' +
    '.message{padding:7px 10px;color:#6e6e73;}' +
    '.settings-row{margin-top:2px;border-top:1px solid #e5e5ea;border-radius:0 0 6px 6px;' +
    'color:#6e6e73;font-size:12px;}' +
    '.unlock{all:unset;box-sizing:border-box;display:block;width:100%;margin-top:2px;' +
    'padding:7px 10px;border-radius:6px;cursor:pointer;text-align:center;' +
    'background:#007aff;color:#ffffff;}' +
    '.unlock:hover,.unlock:focus-visible{background:#0069db;}' +
    // Dark surface for dark-themed sites. Light values above stay the default — this block
    // only redefines colours, never layout, so the avatar, ring, row layout, and ellipsis
    // behaviour are all untouched. `.avatar span` and `.unlock` keep their fixed white text
    // since both sit on their own coloured backgrounds (the avatar's per-entry colour, the
    // blue unlock button) that do not change between themes.
    '@media (prefers-color-scheme: dark){' +
    '.panel{background:#1e1e20;color:#f5f5f7;border-color:#3a3a3c;' +
    'box-shadow:0 4px 16px rgba(0,0,0,0.5);}' +
    '.row{color:#f5f5f7;}' +
    '.row:hover,.row:focus-visible{background:#2c2c2e;}' +
    '.row-more{color:#0a84ff;}' +
    '.row-more:hover,.row-more:focus-visible{background:#2c2c2e;}' +
    '.section{color:#98989d;}' +
    '.entry-username{color:#98989d;}' +
    '.message{color:#98989d;}' +
    '.settings-row{border-top-color:#3a3a3c;color:#98989d;}' +
    '.ring-track{stroke:#555558;}' +
    // Slightly brighter green so the 2FA ring stays legible against the dark panel surface.
    '.ring-arc{stroke:#30d158;}' +
    '}';

  // The shared scaffolding behind both surfaces: a light-DOM host carrying our marker,
  // an isolating closed shadow root, and the layout styles marked important so a page
  // rule cannot hide or move the control. The icon adds a button on top of this; the
  // panel adds its rows. Neither should carry the other's contents — hence styleText is a
  // parameter, not a shared constant: each surface installs its own stylesheet.
  function buildShadowHost(documentRef, markerAttribute, styleText) {
    const doc = documentRef || document;
    const host = doc.createElement('div');
    host.setAttribute(markerAttribute, '');
    // setProperty(..., 'important') because a page's own `!important` CSS rule (e.g.
    // [data-mypass-inline-icon]{display:none!important}) would otherwise beat a plain
    // inline style and could hide or mislocate the control.
    // `fixed`, not `absolute`: coordinates are the viewport numbers getBoundingClientRect
    // returns, so a <body> margin, `position:relative`, or `transform` cannot shift the control
    // (it used to land 8-40 px away on such pages). Hosts are mounted by mountParentFor.
    host.style.setProperty('position', 'fixed', 'important');
    // z-index one below the in-page security warning's 2147483647 so that warning still wins.
    host.style.setProperty('z-index', '2147483646', 'important');
    host.style.setProperty('display', 'block', 'important');
    host.style.setProperty('pointer-events', 'auto', 'important');

    const shadow = host.attachShadow({ mode: 'closed' });
    const style = doc.createElement('style');
    style.textContent = typeof styleText === 'string' ? styleText : '';
    shadow.appendChild(style);

    return { host, shadow };
  }

  function preserveFieldFocus(event) {
    if (isTrustedActivation(event) && event.isPrimary && event.button === 0) {
      event.preventDefault();
    }
  }

  function buildIconHost(documentRef, onActivate) {
    const doc = documentRef || document;
    const { host, shadow } = buildShadowHost(doc, 'data-mypass-inline-icon', ICON_HOST_STYLE);
    const button = doc.createElement('button');
    button.setAttribute('type', 'button');
    button.setAttribute('aria-label', i18n.t('fillFromMyPass'));
    button.setAttribute('title', i18n.t('fillFromMyPass'));
    // The accessible name stays "Fill from MyPass"; these only say a list opens and whether it
    // currently is (togglePanel/closePanel keep aria-expanded in step).
    button.setAttribute('aria-haspopup', 'true');
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('pointerdown', preserveFieldFocus);
    if (onActivate) button.addEventListener('click', (event) => handleIconActivate(event, onActivate));
    button.appendChild(buildKeyGlyph(doc));
    shadow.appendChild(button);
    return { host, shadow, button };
  }

  // The panel's counterpart to buildIconHost. It exists so the marker/stylesheet pairing is
  // decided in one exported place rather than at the call site inside the browser-only
  // block, which no test can reach — that is exactly how the panel ended up wearing the
  // icon's 20x20 button stylesheet.
  function buildPanelHost(documentRef) {
    const doc = documentRef || document;
    return buildShadowHost(doc, 'data-mypass-inline-panel', PANEL_HOST_STYLE);
  }

  // Writes to the overlay host only. The page's own input is never given padding, a
  // wrapper, or any attribute — that is the whole reason for the overlay approach.
  //
  // Viewport coordinates on a `position:fixed` host: `viewport` is kept in the signature for
  // callers but scroll offsets are deliberately ignored. `offset` is what settlePlacementOffset
  // measured for this host: {dx, dy} in the host's local pixels, plus {sx, sy}, the scale its
  // containing block applies on screen (an `html` transform; both default to 1). `left`, `top`,
  // `width` and `height` are LOCAL pixels, but placeIcon works in viewport pixels, so each is
  // divided by the scale: a 28 px icon under `html{transform:scale(.5)}` has to be written as
  // 56 local px to render as 28 on screen, and its position moves with the page by 1/scale.
  function positionHostToField(host, rect, viewport, obstacles = [], clipRect = null, offset = null, box = null) {
    const placed = shared.placement.placeIcon(rect, obstacles, clipRect, box);
    const dx = offset && typeof offset.dx === 'number' ? offset.dx : 0;
    const dy = offset && typeof offset.dy === 'number' ? offset.dy : 0;
    const sx = shared.placement.usableScale(offset && offset.sx);
    const sy = shared.placement.usableScale(offset && offset.sy);
    const left = placed.left / sx + dx;
    const top = placed.top / sy + dy;
    // Tiny fields have no room for both typing and a useful button. The toolbar popup
    // remains available; never grow a button beyond the input or cover most of its text.
    host.style.setProperty('display', placed.fits ? 'block' : 'none', 'important');
    host.style.setProperty('position', 'fixed', 'important');
    host.style.setProperty('width', String(placed.size / sx) + 'px', 'important');
    host.style.setProperty('height', String(placed.size / sy) + 'px', 'important');
    host.style.setProperty('top', String(top) + 'px', 'important');
    host.style.setProperty('left', String(left) + 'px', 'important');
    return {
      fits: placed.fits,
      intended: { left: placed.left, top: placed.top, width: placed.size, height: placed.size }
    };
  }

  // Whether something of the page covers the spot where `input`'s icon sits: a sticky header the
  // field scrolled under, a cookie bar, a modal backdrop. The icon host is fixed and sits above
  // every z-index, so without this check it is drawn over the header in place of the field
  // (goldcar.es, after scrolling the driver details under the step bar). `hitTest(x, y)` lists the
  // elements at a viewport point, topmost first (elementsFromPoint of the field's own root, so a
  // field in a shadow root is hit-tested there); `isOwn(node)` says which are this script's hosts,
  // skipped. `iconRect` is the placed icon's own box (its host's getBoundingClientRect, after
  // placement), and its centre is the point tested. The spot is clear when the topmost other
  // element is the field, inside it, around it (its wrapper or the page itself) or inside its
  // visual box. No hit test, no verdict: not covered.
  function isFieldSpotCovered(input, iconRect, hitTest, isOwn, fieldBoxElement) {
    if (typeof hitTest !== 'function' || !iconRect || iconRect.width <= 0 || iconRect.height <= 0) return false;
    const x = iconRect.left + iconRect.width / 2;
    const y = iconRect.top + iconRect.height / 2;
    let hits;
    try {
      hits = hitTest(x, y);
    } catch (error) {
      return false;
    }
    for (const hit of hits || []) {
      if (typeof isOwn === 'function' && isOwn(hit)) continue;
      if (hit === input) return false;
      if (typeof hit.contains === 'function' && hit.contains(input)) return false;
      if (typeof input.contains === 'function' && input.contains(hit)) return false;
      if (fieldBoxElement && typeof fieldBoxElement.contains === 'function' && fieldBoxElement.contains(hit)) return false;
      return true;
    }
    return false;
  }

  // The elementsFromPoint of the root `input` lives in (its shadow root, or its document).
  function hitTesterFor(input) {
    const root = input && typeof input.getRootNode === 'function' ? input.getRootNode() : null;
    const scope = root && typeof root.elementsFromPoint === 'function' ? root
      : (input && input.ownerDocument && typeof input.ownerDocument.elementsFromPoint === 'function' ? input.ownerDocument : null);
    return scope ? (x, y) => scope.elementsFromPoint(x, y) : null;
  }

  // Where a host for `input` is mounted. A field inside an open modal <dialog> lives in the
  // browser top layer, which paints above every z-index; a host under <html> would be covered
  // and not clickable, so it goes inside that dialog instead. Everything else goes under
  // <html>, not <body>: a `transform`/`filter` on <body> makes it the containing block for
  // fixed descendants and shifts them. `:modal` is Chrome 105+ (the manifest floor is 127),
  // but an unsupported selector throws, so guard it rather than lose the icon.
  function mountParentFor(input) {
    const doc = (input && input.ownerDocument) || document;
    try {
      for (let node = input; node?.closest; node = node.getRootNode?.().host) {
        const dialog = node.closest('dialog:modal');
        if (dialog) return dialog;
      }
    } catch (error) {
      // Unsupported pseudo-class: fall through to the document mount.
    }
    return doc.documentElement;
  }

  // The host's own layout size in local pixels: what positionHostToField wrote, which unlike
  // offsetWidth is not rounded to an integer.
  function localExtent(host, name, fallback) {
    const written = host.style && parseFloat(host.style[name]);
    return written > 0 ? written : fallback;
  }

  // Compares where a host actually landed (and, when `intended` carries a width and height, how
  // big it rendered) with where it was told to go. Returns the fix, or null when it is right:
  // {dx, dy}, the shift in the host's own (local) CSS pixels that closes the position gap, or
  // {dx: 0, dy: 0, sx, sy} when the rendered SIZE is off, because a scaled containing block
  // (`html{transform:scale(.5)}`) renders the local 28 px that was written as 14. The scale is
  // read off the host as rendered size over written size. A size fix never carries a position
  // fix: the position was computed for the old scale and is measured again once the new size
  // is applied. Applies nothing itself.
  function measurePlacementOffset(host, intended) {
    if (!host || typeof host.getBoundingClientRect !== 'function') return null;
    const measured = host.getBoundingClientRect();
    if (!measured || !(measured.width > 0)) return null;
    const scale = shared.placement.scaleFrom(
      measured, localExtent(host, 'width', host.offsetWidth), localExtent(host, 'height', host.offsetHeight)
    );
    if (typeof intended.width === 'number' && typeof intended.height === 'number'
      && (Math.abs(measured.width - intended.width) > 1 || Math.abs(measured.height - intended.height) > 1)) {
      return { dx: 0, dy: 0, sx: scale.x, sy: scale.y };
    }
    return shared.placement.correction(intended, measured, 1, scale);
  }

  // A scale is only an estimate, and a size change moves what the position gap means, so one
  // fix can still leave a gap: apply it, measure again, and repeat a few times. `target` is where
  // the host should be in viewport coordinates (plus its width and height when the caller sizes
  // it); `apply(offset)` writes the host's styles for a given {dx, dy, sx, sy}. Returns the
  // offset and whether the host ended within tolerance, so callers cache the offset as verified
  // only when it really is.
  const PLACEMENT_SETTLE_PASSES = 3;
  function settlePlacementOffset(host, target, offset, apply) {
    let current = offset || { dx: 0, dy: 0 };
    for (let pass = 0; pass < PLACEMENT_SETTLE_PASSES; pass += 1) {
      const fix = measurePlacementOffset(host, target);
      if (!fix) return { offset: current, settled: true };
      current = {
        dx: current.dx + fix.dx,
        dy: current.dy + fix.dy,
        sx: typeof fix.sx === 'number' ? fix.sx : current.sx,
        sy: typeof fix.sy === 'number' ? fix.sy : current.sy
      };
      apply(current);
    }
    return { offset: current, settled: !measurePlacementOffset(host, target) };
  }

  // Syncs that may re-run the settle loop for one host before it is accepted as it is; keeps a
  // page whose host never converges from costing a layout read per scroll frame forever.
  const PLACEMENT_VERIFY_TRIES = 3;

  // A host that needed no correction at all (the usual page) is verified once and never measured
  // again. One that did need a shift or a scale sits in a containing block that is not the
  // viewport (a transformed `html`), and that block scrolls with the page, so the shift that was
  // right a moment ago is wrong after the next scroll: such a host is measured again on every
  // sync, which costs one layout read per frame on those pages only.
  function isIdentityOffset(offset) {
    return !offset || (Math.abs(offset.dx || 0) < 0.01 && Math.abs(offset.dy || 0) < 0.01 && !offset.sx && !offset.sy);
  }

  // An ancestor that is the containing block of `position:fixed` descendants (a transform,
  // perspective, filter or backdrop-filter, `contain: layout|paint|strict|content`, or a
  // will-change naming one of those). Any other ancestor is bypassed by a fixed child, so its
  // `overflow` does not clip it.
  function isFixedContainingBlock(style) {
    if (!style) return false;
    const set = (value) => typeof value === 'string' && value !== '' && value !== 'none' && value !== 'auto';
    return set(style.transform) || set(style.perspective) || set(style.filter) || set(style.backdropFilter)
      || set(style.translate) || set(style.rotate) || set(style.scale)
      || /layout|paint|strict|content/.test(style.contain || '')
      || /transform|perspective|filter|backdrop-filter|translate|rotate|scale|contain/.test(style.willChange || '');
  }

  function fieldClipRect(input, viewport) {
    const clip = { left: 0, top: 0, right: viewport.innerWidth, bottom: viewport.innerHeight };
    const doc = input.ownerDocument;
    // A `position:fixed` field is laid out against the viewport: an `overflow:hidden` wrapper
    // that is not its containing block does not clip it (confirmed in Chrome: the field stays
    // fully visible and clickable while the wrapper is 100 x 40 px). Ignoring that hid the icon
    // on such pages. Once the walk meets a real containing block the field is clipped by it and
    // by every ancestor above it, so the normal rule resumes from there.
    const inputStyle = viewport.getComputedStyle(input) || {};
    let escapesClipping = inputStyle.position === 'fixed';
    // Hosts live under <html> (or a modal dialog), so they do not inherit a field's overflow clipping. Intersect
    // every ancestor scrollport per axis and require the whole button to remain inside it:
    // a partially clipped field must not leave a clickable logo over neighbouring content.
    // Root/body overflow is propagated to the viewport, whose bounds are already included.
    for (let ancestor = input.parentElement;
      ancestor && ancestor !== doc.body && ancestor !== doc.documentElement;
      ancestor = ancestor.parentElement) {
      const style = viewport.getComputedStyle(ancestor);
      if (escapesClipping && isFixedContainingBlock(style)) escapesClipping = false;
      if (escapesClipping) continue;
      const clipsX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX);
      const clipsY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY);
      if (!clipsX && !clipsY) continue;
      const rect = ancestor.getBoundingClientRect();
      // Client bounds exclude borders and scrollbars. Scale those offsets with the box
      // when a site transforms it, keeping all comparisons in viewport coordinates.
      const scaleX = ancestor.offsetWidth ? rect.width / ancestor.offsetWidth : 1;
      const scaleY = ancestor.offsetHeight ? rect.height / ancestor.offsetHeight : 1;
      if (clipsX) {
        clip.left = Math.max(clip.left, rect.left + ancestor.clientLeft * scaleX);
        clip.right = Math.min(clip.right, rect.left + (ancestor.clientLeft + ancestor.clientWidth) * scaleX);
      }
      if (clipsY) {
        clip.top = Math.max(clip.top, rect.top + ancestor.clientTop * scaleY);
        clip.bottom = Math.min(clip.bottom, rect.top + (ancestor.clientTop + ancestor.clientHeight) * scaleY);
      }
    }
    return clip;
  }

  // The visible field box around a slim input: a Material-style field is a 48 px box whose
  // <input> is only 22 px tall, and an icon sized from the input alone is too small to show.
  // Walks a few ancestors and keeps the outermost one that hugs the input (within BOX_SLACK px
  // before, above and below it, no taller than BOX_MAX_HEIGHT), so a row or card around the field
  // is never mistaken for it. Zero-size ancestors (display:contents) are stepped over. Reads
  // geometry only; nothing on the page is touched. Returns {element, rect: {left, top, width,
  // height}} or null.
  //
  // The end side tolerates BOX_END_SLACK instead: sites make room for their own controls (a
  // reveal and a clear button, a suffix) by narrowing the input or by padding the field. On the
  // pz.gov.pl password field the site's CSS shrinks the input by 3.375rem (54 px) inside its
  // container, 70 px short of the visible box with the field's own padding; a 24 px limit saw no
  // box there and the icon stayed hidden. 72 px is room for three 24 px control slots, still far
  // below a row or card, and only the end side gets it. An input tall enough for the icon never
  // reaches the walk (placement ignores the box for it), which keeps the per-frame sync cheap.
  const BOX_SLACK = 24;
  const BOX_END_SLACK = 72;
  const BOX_MAX_HEIGHT = 80;
  const BOX_MAX_LEVELS = 4;
  function findFieldBox(input) {
    const inner = input.getBoundingClientRect();
    if (!shared.placement.needsBox(inner)) return null;
    let best = null;
    let ancestor = input.parentElement;
    for (let level = 0; ancestor && level < BOX_MAX_LEVELS; level += 1, ancestor = ancestor.parentElement) {
      const rect = ancestor.getBoundingClientRect();
      if (!(rect.width > 0) || !(rect.height > 0)) continue;
      const hugs = rect.left <= inner.left + 1 && rect.top <= inner.top + 1
        && rect.left + rect.width >= inner.left + inner.width - 1
        && rect.top + rect.height >= inner.top + inner.height - 1
        && inner.left - rect.left <= BOX_SLACK && inner.top - rect.top <= BOX_SLACK
        && rect.left + rect.width - (inner.left + inner.width) <= BOX_END_SLACK
        && rect.top + rect.height - (inner.top + inner.height) <= BOX_SLACK
        && rect.height <= BOX_MAX_HEIGHT;
      if (!hugs) break;
      if (rect.height > inner.height + 1) {
        best = { element: ancestor, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
      }
    }
    return best;
  }

  function fieldVisualBox(input) {
    const found = findFieldBox(input);
    return found ? found.rect : null;
  }

  // Visible site controls (reveal, clear, suffix buttons) the icon must stay clear of. `scope`
  // is the field box when there is one: its controls are not all inside the input's own
  // container (a suffix button is a sibling of it). Without a box the scan is limited to the
  // input's container, so controls elsewhere in a form never change an icon's alignment. SVGs
  // inside a button inherit the button's measured bounds.
  function fieldControlRects(input, scope) {
    const wrapper = scope || input.parentElement;
    if (!wrapper) return [];
    return Array.from(wrapper.querySelectorAll('button, [role="button"], a[href]'))
      .filter((control) => {
        const style = input.ownerDocument.defaultView.getComputedStyle(control);
        return style.visibility !== 'hidden' && style.display !== 'none';
      })
      .map((control) => control.getBoundingClientRect());
  }

  const PANEL_MESSAGES = {
    // Getters, so the text is looked up when a panel opens and not when the script loads.
    get empty() { return i18n.t('panelEmpty'); },
    get locked() { return i18n.t('myPassLocked'); },
    get pairingRequired() { return i18n.t('panelPairingRequired'); },
    get unavailable() { return i18n.t('panelUnavailable'); },
    get identityEmpty() { return i18n.t('panelNoAddresses'); },
    get cardEmpty() { return i18n.t('panelNoCards'); },
  };

  // Countdown ring geometry for the row's TOTP indicator. Deliberately smaller than the
  // popup's own 32px ring (this is a compact list row), but the same visual language: a green
  // stroke that empties as the current 30s TOTP period runs out.
  const PANEL_RING_PERIOD_SECONDS = 30;
  const PANEL_RING_RADIUS = 8;
  const PANEL_RING_CIRCUMFERENCE = 2 * Math.PI * PANEL_RING_RADIUS;

  // Wall-clock only — this NEVER reads the entry's secret. It is derived purely from
  // Date.now(), the same clock every TOTP authenticator already relies on, so it can convey
  // "the code is about to rotate" without ever knowing what the code is.
  function panelRingFraction(nowMs) {
    return 1 - ((nowMs / 1000) % PANEL_RING_PERIOD_SECONDS) / PANEL_RING_PERIOD_SECONDS;
  }

  // Built entirely from createElementNS + setAttribute, never innerHTML — the same
  // Trusted-Types reason as buildKeyGlyph above; this feature was already bitten by exactly
  // that on a require-trusted-types-for 'script' site. The ring is an INDICATOR ONLY: it
  // carries no text, no title/code, and — critically — no click listener of its own. It must
  // never call getTotp or otherwise reveal/copy the code; the panel's whole trust model is
  // that no secret is ever held here. Clicks still reach the row because the ring is nested
  // inside the row <button> and clicks bubble — the ring itself just never listens.
  function buildPanelRing(doc) {
    const wrapper = doc.createElement('div');
    wrapper.setAttribute('class', 'ring');

    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');

    const track = doc.createElementNS(SVG_NS, 'circle');
    track.setAttribute('class', 'ring-track');
    const circle = doc.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('class', 'ring-arc');
    for (const outline of [track, circle]) {
      outline.setAttribute('cx', '10');
      outline.setAttribute('cy', '10');
      outline.setAttribute('r', String(PANEL_RING_RADIUS));
      outline.setAttribute('fill', 'none');
      outline.setAttribute('stroke-width', '2');
    }
    circle.setAttribute('stroke', '#34c759');
    circle.setAttribute('stroke-linecap', 'round');
    circle.setAttribute('transform', 'rotate(-90 10 10)');
    circle.setAttribute('stroke-dasharray', String(PANEL_RING_CIRCUMFERENCE));
    const fraction = panelRingFraction(Date.now());
    circle.style.strokeDashoffset = String(PANEL_RING_CIRCUMFERENCE * (1 - fraction));

    svg.appendChild(track);
    svg.appendChild(circle);
    wrapper.appendChild(svg);
    return { wrapper, circle };
  }

  function buildPanelContent(documentRef, routed, callbacks) {
    const doc = documentRef || document;
    const root = doc.createElement('div');
    // Layout rules live in PANEL_HOST_STYLE inside the panel's closed shadow root.
    root.setAttribute('class', 'panel');
    const rows = [];
    // Every ring's <circle> element, so the caller (togglePanel) can animate them on a single
    // shared ticker while the panel is open — buildPanelContent itself stays a pure, timer-free
    // function so it remains directly callable from node tests.
    const ringCircles = [];
    let unlockButton = null;

    if (routed.panel === 'entries') {
      for (const entry of routed.entries) {
        const row = doc.createElement('button');
        row.setAttribute('type', 'button');
        row.setAttribute('class', 'row');
        row.setAttribute('data-entry-id', entry.id);
        // A card row's brand, last four and holder are CSS generated content, as in the save
        // and passkey sheets: Blink's find-in-page searches text nodes even in a closed shadow
        // root, so a page could otherwise probe for cards the user never picked. The row's
        // aria-label names it for assistive technology.
        const generated = entry.kind === 'card';
        const label = (node, text) => {
          if (generated) node.setAttribute('data-label', text);
          else node.textContent = text;
        };
        if (generated) row.setAttribute('aria-label', [entry.title, entry.username].filter(Boolean).join(', '));

        const avatar = doc.createElement('div');
        avatar.setAttribute('class', 'avatar');
        avatar.style.backgroundColor = colorForTitle(entry.title);
        const avatarLetter = doc.createElement('span');
        label(avatarLetter, letterFromTitle(entry.title));
        avatar.appendChild(avatarLetter);
        row.appendChild(avatar);

        const textCol = doc.createElement('div');
        textCol.setAttribute('class', 'entry-text');
        const titleEl = doc.createElement('div');
        titleEl.setAttribute('class', 'entry-title');
        label(titleEl, entry.title);
        textCol.appendChild(titleEl);
        if (entry.username) {
          const usernameEl = doc.createElement('div');
          usernameEl.setAttribute('class', 'entry-username');
          label(usernameEl, entry.username);
          textCol.appendChild(usernameEl);
        }
        row.appendChild(textCol);

        const provider = entry.signInProvider;
        if (shared.socialSignIn.isProvider(provider)) {
          row.appendChild(shared.socialSignIn.buildProviderMark(doc, provider,
            i18n.t('socialSignInProviderMark', shared.socialSignIn.PROVIDER_NAMES[provider])));
        }

        if (entry.hasTotp) {
          const ring = buildPanelRing(doc);
          row.appendChild(ring.wrapper);
          ringCircles.push(ring.circle);
        }

        if (routed.sectionBefore && routed.sectionBefore[entry.id]) {
          const section = doc.createElement('div');
          section.setAttribute('class', 'section');
          section.textContent = routed.sectionBefore[entry.id];
          root.appendChild(section);
        }
        row.addEventListener('click', (event) => callbacks.onSelect(event, entry.id, entry));
        if (entry.kind === 'person' && callbacks.onMore) {
          // A person row's secondary control picks another address than the default one.
          const wrap = doc.createElement('div');
          wrap.setAttribute('class', 'row-wrap');
          wrap.appendChild(row);
          const more = doc.createElement('button');
          more.setAttribute('type', 'button');
          more.setAttribute('class', 'row-more');
          more.setAttribute('aria-label', i18n.t('panelChooseAddressFor', entry.title));
          more.textContent = i18n.t('panelChooseAddress');
          more.addEventListener('click', (event) => callbacks.onMore(event, entry));
          wrap.appendChild(more);
          root.appendChild(wrap);
        } else {
          root.appendChild(row);
        }
        rows.push(row);
      }
    } else {
      const message = doc.createElement('div');
      message.setAttribute('class', 'message');
      message.textContent = PANEL_MESSAGES[routed.panel] || PANEL_MESSAGES.unavailable;
      root.appendChild(message);

      if (routed.panel === 'locked') {
        unlockButton = doc.createElement('button');
        unlockButton.setAttribute('type', 'button');
        unlockButton.setAttribute('class', 'unlock');
        unlockButton.textContent = i18n.t('unlockMyPass');
        unlockButton.addEventListener('click', (event) => callbacks.onUnlock(event));
        root.appendChild(unlockButton);
      }
    }

    return { root, rows, unlockButton, ringCircles };
  }

  // The inline panel's "Generate password" action — a plain row, not one of
  // buildPanelContent's credential rows, since it has no entry behind it. Appended
  // by togglePanel only for a field kind === 'password' with isNewPassword === true.
  function buildGeneratePasswordRow(doc, onClick) {
    const row = doc.createElement('button');
    row.setAttribute('type', 'button');
    row.setAttribute('class', 'row generate-password-row');
    row.textContent = i18n.t('generatePassword');
    row.addEventListener('pointerdown', preserveFieldFocus);
    row.addEventListener('click', onClick);
    return row;
  }

  // "MyPass settings", the last row of the picker in every state. It carries no page data and
  // the caller sends one fixed message, so there is nothing for a page to steer.
  function buildSettingsRow(doc, onClick) {
    const row = doc.createElement('button');
    row.setAttribute('type', 'button');
    row.setAttribute('class', 'row settings-row');
    row.textContent = i18n.t('myPassSettings');
    row.addEventListener('click', (event) => onClick(event));
    return row;
  }

  // Decides what the generate-password row's click handler does with the bridge's
  // response — pure, so the branch a user actually sees is unit-testable without a DOM.
  // A successful generatedPassword response fills; every other shape surfaces a message
  // instead of silently closing the panel. Task 11 deliberately split "your own generator
  // has no character types enabled" from "this site's requirements could not be
  // satisfied" into two different `error` messages, specifically so each points the user
  // at the right place to fix it — collapsing them back into one generic string here would
  // undo that, so an `error` response's own `message` is always used verbatim. Falls back
  // to PANEL_MESSAGES.unavailable only when there is no usable response at all (extension
  // context lost, native host unreachable with no message attached).
  function classifyGeneratePasswordResponse(response) {
    if (response && response.type === 'generatedPassword' && response.password) {
      return { action: 'fill', password: response.password };
    }
    if (response && response.type === 'locked') {
      return { action: 'showMessage', message: PANEL_MESSAGES.locked };
    }
    if (response && response.type === 'pairingRequired') {
      return { action: 'showMessage', message: PANEL_MESSAGES.pairingRequired };
    }
    if (response && response.type === 'error' && response.message) {
      return { action: 'showMessage', message: response.message };
    }
    return { action: 'showMessage', message: PANEL_MESSAGES.unavailable };
  }

  // Renders a generatePassword failure using the panel's own vocabulary — the same
  // `.message` element buildPanelContent already renders for locked/pairingRequired/
  // unavailable panels — rather than inventing a second presentation for this one action.
  // Replaces any message already shown so retrying (e.g. after unlocking) doesn't stack
  // duplicates.
  function showGeneratePasswordMessage(doc, root, text) {
    const existing = root.querySelector('.generate-password-message');
    if (existing) existing.remove();
    const message = doc.createElement('div');
    message.setAttribute('class', 'message generate-password-message');
    message.textContent = text;
    root.appendChild(message);
  }

  // Set by the browser-only wiring below, once icons/observers/panel actually exist to tear
  // down. Stays a no-op under node and in the sliver of time before that wiring runs — there
  // is nothing to release yet in either case.
  let handleExtensionContextLost = () => {};

  // An unpacked extension reload destroys the context of content scripts already injected
  // into open tabs, while leaving their DOM on the page. `chrome.runtime.id` is the cheapest
  // reliable signal: it is undefined once the context is gone, and reading it never throws.
  // Every message this script sends must be guarded by it, or a stale icon throws
  // "Extension context invalidated" on click instead of quietly doing nothing.
  function isExtensionContextAlive(chromeRef) {
    const ref = chromeRef || (typeof chrome !== 'undefined' ? chrome : null);
    return !!(ref && ref.runtime && ref.runtime.id);
  }

  // The single choke point every chrome.runtime.sendMessage call in this file goes through.
  // When the context is dead the send is skipped — never attempted, never thrown — and
  // handleExtensionContextLost runs so any injected UI (icons, an open panel, observers, the
  // ring ticker) is torn down instead of being left on the page looking alive. `chromeRef` is
  // test-only plumbing, mirroring isExtensionContextAlive above; real call sites omit it and
  // get the global `chrome`.
  function sendRuntimeMessage(message, callback, chromeRef) {
    const ref = chromeRef || (typeof chrome !== 'undefined' ? chrome : null);
    if (!isExtensionContextAlive(ref)) {
      handleExtensionContextLost();
      return;
    }
    ref.runtime.sendMessage(message, callback);
  }

  if (typeof chrome !== 'undefined' && typeof document !== 'undefined') {
    // Reference comparison only — reading properties of a cross-origin window.top throws,
    // comparing the reference does not.
    const IS_TOP_FRAME = window.top === window;
    const passkeySheet = IS_TOP_FRAME && location.protocol === 'https:' && typeof mypassPasskeySheet !== 'undefined'
      ? mypassPasskeySheet.createController({
        document,
        send: (message) => sendRuntimeMessage(message, () => { void chrome.runtime.lastError; })
      })
      : null;
    const offerPage = IS_TOP_FRAME && location.protocol === 'https:' && typeof mypassAutofillOfferEdits !== 'undefined'
      && mypassAutofillOfferEdits && typeof mypassAutofillOfferSheet !== 'undefined'
      ? createAutofillOfferPage({
        document, location, edits: mypassAutofillOfferEdits, workerId: chrome.runtime.id,
        workerUrl: chrome.runtime.getURL('background-loader.js'),
        passkeyIsOpen: () => passkeySheet?.isOpen() === true,
        makeSheet: (send) => mypassAutofillOfferSheet.createController({ document, send }),
        send: (message) => new Promise((resolve) => {
          if (!isExtensionContextAlive()) {
            teardownExtensionContext();
            resolve(null);
            return;
          }
          sendRuntimeMessage(message, (response) => resolve(chrome.runtime.lastError ? null : response));
        })
      })
      : null;
    const retireOffer = (event) => {
      if (event.isTrusted === true) offerPage.retire();
    };
    const syncOfferRoute = (event) => {
      if (event.isTrusted === true) offerPage.routeChanged();
    };
    const onOfferAvailability = (event) => {
      if (autofillSettingsReady) offerPage.onAvailability(event);
    };
    if (offerPage) {
      document.addEventListener('input', offerPage.onInput, true);
      document.addEventListener('visibilitychange', onOfferAvailability, true);
      window.addEventListener('focus', onOfferAvailability);
      window.addEventListener('pagehide', retireOffer, true);
      window.addEventListener('popstate', syncOfferRoute, true);
      window.addEventListener('hashchange', syncOfferRoute, true);
      window.navigation?.addEventListener('currententrychange', syncOfferRoute);
    }
    const runsHere = (feature) => isFeatureEnabledInFrame(feature, IS_TOP_FRAME);

    const state = {
      lastLoginPrompt: null,
      totpBannerDismissed: null,
    };
    // Defaults match today's page until chrome.storage answers. Icons wait for
    // that answer so a saved "off" does not flash an icon first.
    let pageAutofillSettings = shared.autofillSettings.defaultAutofillSettings();
    let autofillSettingsReady = false;
    const cardSettings = createCardSettingsGate(shared.autofillSettings.normalizeAutofillSettings);
    const hostedCard = !IS_TOP_FRAME && location.protocol === 'https:' && typeof mypassHostedCardFrame !== 'undefined'
      ? mypassHostedCardFrame.create({
        view: window, cardForm: shared.cardForm, setValue: setNativeValue,
        enabled: () => autofillSettingsReady && cardSettings.on(),
      }) : null;

    const attachedIcons = new Map();
    let openPanel = null;
    let syncScheduled = false;
    let panelRequestId = 0;
    let cardPanelLockedAt = -Infinity;
    // The field of the latest menu togglePanel opened or asked for: releasing its icon also drops
    // that menu and any reply still on its way.
    let panelAnchor = null;
    // The MutationObserver returned by observeTotpCandidates() below, captured so
    // teardownExtensionContext can disconnect it once the extension context dies.
    let mutationObserver = null;
    // One bounded tree walk visits at most 4,096 elements across light DOM and 24 open
    // shadow roots (up to six levels deep). Use observers for edits to discovered roots.
    // attachShadow() itself emits no mutation, so also discover roots while the tab is visible.
    let openRoots = [];
    const loginLandingStarted = Date.now();
    let cardSubmitWatcher;
    function bindCardEvents(root, bind) {
      if (!cardSubmitWatcher) return;
      const method = bind ? 'addEventListener' : 'removeEventListener';
      root[method]('submit', cardSubmitWatcher.onSubmit, true);
      root[method]('click', cardSubmitWatcher.onClick, true);
    }
    function fieldRoots() { return [document, ...openRoots]; }
    const rootObserver = new MutationObserver(() => {
      clearTimeout(shadowSweep);
      shadowSweep = setTimeout(() => {
        attachIcons();
        automaticCodePage.sweep();
        reportLoginLandingAfterMutation();
      }, 400);
    });
    let shadowSweep;
    function discoverOpenRoots() {
      if (typeof document.createTreeWalker !== 'function') return false;
      const found = [];
      const queue = [{ root: document, depth: 0 }];
      let remaining = 4096;
      for (let index = 0; index < queue.length && remaining > 0; index++) {
        const { root, depth } = queue[index];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let element = walker.nextNode();
        for (; element && remaining > 0; element = walker.nextNode()) {
          remaining -= 1;
          if (element.shadowRoot && depth < 6 && queue.length < 25) {
            queue.push({ root: element.shadowRoot, depth: depth + 1 });
          }
        }
        // Only hand a shadow root to the shared classifiers if its whole subtree fit
        // in the walk budget. Their selector queries then stay within that same bound.
        if (root !== document && !element) found.push(root);
      }
      if (found.length === openRoots.length && found.every((root, index) => root === openRoots[index])) return false;
      rootObserver.disconnect();
      for (const root of openRoots) {
        if (!found.includes(root)) {
          bindLoginEvents(root, false);
          bindCardEvents(root, false);
          root.removeEventListener('scroll', scheduleSync, true);
          root.removeEventListener('input', automaticCodePage.noteEdit, true);
        }
      }
      for (const root of found) {
        if (!openRoots.includes(root)) {
          bindLoginEvents(root, true);
          bindCardEvents(root, true);
          root.addEventListener('scroll', scheduleSync, true);
          root.addEventListener('input', automaticCodePage.noteEdit, true);
        }
        rootObserver.observe(root, { subtree: true, childList: true, attributes: true,
          attributeFilter: ['type', 'name', 'autocomplete', 'disabled', 'readonly', 'hidden', 'form', 'class', 'style', 'aria-hidden'] });
      }
      openRoots = found;
      return true;
    }
    const shadowDiscoveryTimer = window.setInterval?.(() => {
      if (!document.hidden && discoverOpenRoots()) {
        attachIcons();
        automaticCodePage.sweep();
      }
    }, 1000);

    const inlineFill = createInlineFillIntent();
    window.addEventListener('pagehide', inlineFill.clear);

    function releaseIcon(input, record) {
      if (input === panelAnchor || (openPanel && openPanel.input === input)) closePanel();
      if (record.resizeObserver) record.resizeObserver.disconnect();
      record.host.remove();
      attachedIcons.delete(input);
    }

    // Drops hosts and ResizeObservers whose input has left the document. Called from both
    // syncIconPositions and attachIcons: an SPA that removes fields without adding any and
    // without a scroll fires no scroll/resize, and a disconnected input fires no
    // ResizeObserver either, so syncIconPositions alone would never run and the stale hosts
    // would persist. attachIcons is the MutationObserver's debounced callback, which does
    // run on exactly that DOM change.
    function pruneDetachedIcons() {
      attachedIcons.forEach((record, input) => {
        if (!input.isConnected || (input.getRootNode?.().host && !openRoots.includes(input.getRootNode()))) releaseIcon(input, record);
      });
    }

    // Places one icon host and, the first time it lands in a given mount parent, measures where
    // it really ended up. A mismatch (an `html` transform, CSS zoom, a transformed dialog) is
    // stored on the record and reused, so scrolling does not force a layout read per frame.
    function placeIconHost(record, input, rect) {
      const parent = mountParentFor(input);
      if (parent && record.host.parentNode !== parent) {
        parent.appendChild(record.host);
        record.verified = false;
        record.verifyTries = 0;
        record.offset = null;
      }
      const found = findFieldBox(input);
      const box = found ? found.rect : null;
      const controls = fieldControlRects(input, found ? found.element : null);
      const result = positionHostToField(
        record.host, rect, window, controls, fieldClipRect(input, window), record.offset, box
      );
      if (result.fits && !record.verified) {
        const settled = settlePlacementOffset(record.host, result.intended, record.offset, (offset) => {
          positionHostToField(
            record.host, rect, window, controls, fieldClipRect(input, window), offset, box
          );
        });
        record.offset = settled.offset;
        if (!settled.settled) record.verifyTries = (record.verifyTries || 0) + 1;
        record.verified = settled.settled
          ? isIdentityOffset(settled.offset)
          : record.verifyTries >= PLACEMENT_VERIFY_TRIES;
      }
    }

    function syncIconPositions() {
      syncScheduled = false;
      pruneDetachedIcons();
      attachedIcons.forEach((record, input) => {
        const rect = input.getBoundingClientRect();
        const offscreen = rect.bottom < 0 || rect.top > window.innerHeight || rect.width === 0;
        // important for the same reason as buildIconHost/positionHostToField: a plain
        // assignment here would silently drop the !important flag those set initially.
        record.host.style.setProperty('display', offscreen ? 'none' : 'block', 'important');
        if (offscreen) return;
        placeIconHost(record, input, rect);
        if (record.host.style.getPropertyValue('display') === 'none') return; // did not fit
        // A field scrolled under a sticky header is on screen but not visible: its icon would be
        // drawn over the header. Hit-test where the icon was really placed (isFieldSpotCovered);
        // all of this runs in one frame, so a covered icon is never painted.
        const found = findFieldBox(input);
        const covered = isFieldSpotCovered(
          input, record.host.getBoundingClientRect(), hitTesterFor(input), isOwnHost, found ? found.element : null
        );
        if (covered) record.host.style.setProperty('display', 'none', 'important');
      });
      positionOpenPanel();
    }

    function scheduleSync() {
      if (syncScheduled) return;
      syncScheduled = true;
      window.requestAnimationFrame(syncIconPositions);
    }

    function attachIconTo(input, kind) {
      if (attachedIcons.has(input)) return;
      // Same reason as observeTotpCandidates: a bodyless document (SVG/XML in an iframe)
      // has nowhere to mount the host. Such a document cannot contain an <input> either,
      // so this should be unreachable — but "should be" is not a guarantee worth an
      // uncaught TypeError in a stranger's ad frame.
      if (!document.body || !document.documentElement) return;
      const { host, button } = buildIconHost(document, () => togglePanel(input, kind));
      const record = { host, button, kind, verified: false, offset: null };
      attachedIcons.set(input, record);
      // Position synchronously before the first paint so the icon never flashes at the
      // viewport origin and then jumps into place on the next rAF. The host must be in the
      // document before it can be measured, so mount first (placeIconHost does that too).
      const parent = mountParentFor(input);
      parent.appendChild(host);
      placeIconHost(record, input, input.getBoundingClientRect());

      const resizeObserver = new ResizeObserver(scheduleSync);
      resizeObserver.observe(input);
      record.resizeObserver = resizeObserver;
      scheduleSync();
    }

    function attachIcons() {
      discoverOpenRoots();
      const sweep = autofillSettingsReady && pageAutofillSettings.showFieldIcon;
      const cardSets = sweep ? liveCardSets() : null;
      for (const scope of fieldRoots()) rememberPasswordFields(scope, cardSets?.cardNodes);
      if (!autofillSettingsReady) return;
      pruneDetachedIcons();
      if (!sweep) {
        attachedIcons.forEach((record, input) => releaseIcon(input, record));
        return;
      }
      // Checkouts first, scanned once for the whole sweep: the card number field of each card
      // group gets the card icon, and no card field keeps or gets a login or identity icon (the
      // login and registration classifiers below take the same set). Icons whose field changed
      // role since the last sweep go first (staleIconInputs), so a reused field never keeps its
      // old menu.
      const { cardNodes, cardInputs } = cardSets;
      const stale = staleIconInputs(attachedIcons, cardInputs, cardNodes, panelAnchor);
      if (stale.closePanel) closePanel();
      for (const input of stale.release) releaseIcon(input, attachedIcons.get(input));
      for (const input of cardInputs) attachIconTo(input, 'card');
      // Registration forms next: their identity and address fields get the identity icon, which
      // takes the place of the login icon on the same field (an email there is a person's email,
      // not the login of a saved account). Password fields keep their own icon and generator.
      const identityInputs = new Set();
      if (identityFeatureOn()) {
        for (const form of fieldRoots().flatMap((scope) => shared.registrationForm.find(scope, { cardNodes }))) {
          for (const field of shared.registrationForm.fillableFields(form)) {
            if (cardNodes.has(field.node)) continue;
            identityInputs.add(field.node);
            attachIconTo(field.node, 'identity');
          }
        }
      }
      for (const scope of fieldRoots()) {
        const groups = new Map();
        const groupFor = (input) => {
          const key = input.form || input;
          if (!groups.has(key)) groups.set(key, shared.formDetection.loginGroup(key));
          return groups.get(key);
        };
        for (const field of findFillableFields(scope, { cardNodes })) {
          if (cardNodes.has(field.input)) continue;
          if (field.kind === 'username' && identityInputs.has(field.input)) continue;
          attachIconTo(field.input, field.kind);
        }
        for (const form of Array.from(scope.querySelectorAll('form')).slice(0, 128)) {
          const { username } = groupFor(form);
          if (username && !identityInputs.has(username) && isFieldVisible(username)) attachIconTo(username, 'username');
        }
      }
      scheduleSync();
    }

    // The page's checkouts as they are now: every card field (`cardNodes`) and the number fields
    // that get the card icon (`cardInputs`, empty while cards are off).
    function liveCardSets() {
      const cardNodes = new Set();
      const cardInputs = new Set();
      for (const scope of fieldRoots()) {
        const inspected = shared.cardForm.inspect(scope);
        for (const node of inspected.cardNodes) cardNodes.add(node);
        if (!cardFeatureOn()) continue;
        for (const group of inspected.groups) {
          const number = shared.cardForm.numberTarget(group);
          if (number) cardInputs.add(number);
        }
      }
      return { cardNodes, cardInputs };
    }

    // An icon's menu opens, and its reply mounts, only while the icon's kind still fits its field.
    function iconStillFits(input, kind) {
      const { cardNodes, cardInputs } = liveCardSets();
      return input.isConnected && iconKindFits(kind, input, cardInputs, cardNodes);
    }

    // Card icons and fills need the card switch, an https page and the top frame.
    function cardFeatureOn() {
      return runsHere('cardIcon') && cardSettings.on()
        && shared.urlMatch.isHttpsAddressPage(location.href);
    }

    // Identity icons and fills need the address switch, an https page and the top frame.
    function identityFeatureOn() {
      return runsHere('identityIcon') && pageAutofillSettings.showAddresses === true
        && shared.urlMatch.isHttpsAddressPage(location.href);
    }

    // The single ticker driving every ring in the currently-open panel. Kept outside
    // openPanel so closePanel can always reach it and clear it unconditionally — panels open
    // and close constantly, and an interval left running after close is a leak.
    let panelRingTimer = null;

    function stopPanelRingAnimation() {
      if (panelRingTimer === null) return;
      clearInterval(panelRingTimer);
      panelRingTimer = null;
    }

    function closePanel() {
      // Bumping here is what makes Escape / outside-click cancel an in-flight request,
      // not just remove an already-built panel.
      panelRequestId += 1;
      // Wired in unconditionally (not inside the `if (!openPanel)` branch below) so the ring
      // ticker can never outlive the panel it belonged to, no matter which path led here.
      // stopPanelRingAnimation is itself a no-op once already stopped, so this is idempotent.
      stopPanelRingAnimation();
      if (!openPanel) return;
      setIconExpanded(openPanel.input, false);
      openPanel.host.remove();
      openPanel = null;
    }

    // aria-expanded mirrors whether this field's picker is open. Set on open, and cleared by
    // closePanel for every way a panel goes away (Escape, outside click, selection, the field
    // leaving the document).
    function setIconExpanded(input, expanded) {
      const record = attachedIcons.get(input);
      if (record && record.button) record.button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }

    // Opens below the field, flips above when there is not enough room, clamps into the
    // viewport, and caps the height so a long list scrolls inside the panel. Re-run on every
    // scroll/resize sync because the host is fixed. A field scrolled out of view closes the
    // panel instead of leaving it floating over unrelated content.
    function positionOpenPanel() {
      if (!openPanel) return;
      const rect = openPanel.input.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.width === 0) {
        closePanel();
        return;
      }
      const host = openPanel.host;
      const box = host.getBoundingClientRect();
      // placeFloating works on the picker's RENDERED size and answers in viewport pixels; the
      // host's styles are LOCAL pixels of its containing block, so every length it receives is
      // divided by that block's scale (rendered over written size, as for the icon). The
      // position stays viewport / scale + a cached offset, which keeps it right while scrolling.
      // Taken once. The picker is mounted under the same parent as the field's icon, so it shares
      // that icon's containing block, and the icon's scale is exact (the size it wrote over the
      // size it rendered). Only without one is the scale read off the picker itself, from
      // offsetWidth/offsetHeight, which are rounded; re-reading them on every scroll frame
      // would let the scale jitter.
      if (!openPanel.scale && box.width > 0 && box.height > 0) {
        const iconRecord = attachedIcons.get(openPanel.input);
        const iconScale = iconRecord && iconRecord.offset;
        openPanel.scale = iconScale && (iconScale.sx || iconScale.sy)
          ? { x: shared.placement.usableScale(iconScale.sx), y: shared.placement.usableScale(iconScale.sy) }
          : shared.placement.scaleFrom(
            box, localExtent(host, 'width', host.offsetWidth), localExtent(host, 'height', host.offsetHeight)
          );
      }
      const scale = openPanel.scale || { x: 1, y: 1 };
      const placed = shared.placement.placeFloating(
        rect, { width: Math.max(box.width, 1), height: Math.max(box.height, 1) }, window
      );
      const write = (offset) => {
        host.style.setProperty('top', String(placed.top / scale.y + offset.dy) + 'px', 'important');
        host.style.setProperty('left', String(placed.left / scale.x + offset.dx) + 'px', 'important');
      };
      host.style.setProperty('--mypass-panel-max-height', String(placed.maxHeight / scale.y) + 'px', 'important');
      write(openPanel);
      host.style.setProperty('min-width', String(Math.min(rect.width, 320) / scale.x) + 'px', 'important');
      if (!openPanel.verified) {
        const settled = settlePlacementOffset(
          host, { left: placed.left, top: placed.top }, { dx: openPanel.dx, dy: openPanel.dy }, write
        );
        openPanel.dx = settled.offset.dx;
        openPanel.dy = settled.offset.dy;
        if (!settled.settled) openPanel.verifyTries = (openPanel.verifyTries || 0) + 1;
        openPanel.verified = settled.settled
          ? isIdentityOffset(settled.offset)
          : openPanel.verifyTries >= PLACEMENT_VERIFY_TRIES;
      }
    }

    // Runs once sendRuntimeMessage detects the extension context is gone (an unpacked
    // reload orphaned this content script while its DOM stayed on the page). Reuses the
    // existing release machinery rather than a parallel teardown path: closePanel() already
    // clears the ring ticker unconditionally, and releaseIcon() is the same function
    // pruneDetachedIcons uses per-icon. Idempotent — closePanel/releaseIcon/disconnect are
    // all safe to call again, and a second pass here simply finds nothing left to do.
    function teardownExtensionContext() {
      passkeySheet?.dispose();
      socialSaveCardPage?.dispose();
      socialSaveCardPage = null;
      cardSavePage?.dispose();
      cardSavePage = null;
      disposeLoginSavePage?.();
      socialObservationChanges?.removeListener(onSocialObservationChanged);
      socialObservationChanges = null;
      if (offerPage) {
        offerPage.dispose();
        document.removeEventListener('input', offerPage.onInput, true);
        document.removeEventListener('visibilitychange', onOfferAvailability, true);
        window.removeEventListener('focus', onOfferAvailability);
        window.removeEventListener('pagehide', retireOffer, true);
        window.removeEventListener('popstate', syncOfferRoute, true);
        window.removeEventListener('hashchange', syncOfferRoute, true);
        window.navigation?.removeEventListener('currententrychange', syncOfferRoute);
      }
      inlineFill.clear();
      rootObserver.disconnect();
      clearTimeout(shadowSweep);
      window.clearInterval?.(shadowDiscoveryTimer);
      for (const root of fieldRoots()) {
        bindLoginEvents(root, false);
        bindCardEvents(root, false);
      }
      for (const root of openRoots) {
        root.removeEventListener('scroll', scheduleSync, true);
        root.removeEventListener('input', automaticCodePage.noteEdit, true);
      }
      document.removeEventListener('input', automaticCodePage.noteEdit, true);
      document.removeEventListener('focusin', automaticCodePage.sweepSoon, true);
      document.removeEventListener('visibilitychange', automaticCodePage.sweepSoon, true);
      automaticCodePage.dispose();
      openRoots = [];
      closePanel();
      Array.from(attachedIcons.entries()).forEach(([input, record]) => releaseIcon(input, record));
      if (mutationObserver) mutationObserver.disconnect();
      if (totpImageLoadListener) {
        document.removeEventListener('load', totpImageLoadListener, true);
        totpImageLoadListener = null;
        totpImageLoadListenerAttached = false;
      }
      if (socialSignInPage) socialSignInPage.stop();
    }
    // The social sign-in page controller (startSocialSignIn, below), or null.
    let socialSignInPage = null;
    let socialSaveCardPage = null;
    let cardSavePage = null;
    let loginSaveSheet = null;
    let disposeLoginSavePage;
    let askForLoginSaveSheet;
    let socialObservationChanges = null;
    handleExtensionContextLost = teardownExtensionContext;

    // Adds the settings row, mounts the panel under the field and starts its ring ticker. Shared
    // by the credential panel and the registration identity panel.
    function mountPanel(input, host, shadow, content, containsCardRows = false) {
      // Last row in every state, so settings stay reachable from the page even in a window
      // with no toolbar button to click.
      content.root.appendChild(buildSettingsRow(document, (event) => {
        if (!isTrustedActivation(event)) return;
        sendRuntimeMessage({ type: 'openMyPassSettings' });
        closePanel();
      }));
      shadow.appendChild(content.root);
      // Mounted invisibly first so it can be measured before the flip/clamp decision.
      host.style.setProperty('visibility', 'hidden', 'important');
      host.style.setProperty('top', '0px', 'important');
      host.style.setProperty('left', '0px', 'important');
      mountParentFor(input).appendChild(host);
      openPanel = { host, input, containsCardRows, dx: 0, dy: 0, verified: false };
      setIconExpanded(input, true);
      positionOpenPanel();
      if (openPanel && openPanel.host === host) host.style.setProperty('visibility', 'visible', 'important');

      // Animate the countdown ring(s) on a single shared 1Hz ticker while the panel stays
      // open — purely cosmetic, driven by the wall clock (panelRingFraction), never by the
      // entry's secret. No-op when this panel has no TOTP entries.
      if (content.ringCircles.length > 0) {
        panelRingTimer = setInterval(() => {
          const offset = PANEL_RING_CIRCUMFERENCE * (1 - panelRingFraction(Date.now()));
          for (const circle of content.ringCircles) {
            circle.style.strokeDashoffset = String(offset);
          }
        }, 1000);
      }
    }

    // The identity panel of a registration form field: the vault's people, then the addresses no
    // person links. Choosing a row fills every fillable field of that form at once
    // (registration-form.js `fillSelection`); a person brings its default linked address along,
    // and a person row's secondary control opens the address picker for another one.
    function openIdentityPanel(input) {
      panelRequestId += 1;
      const requestId = panelRequestId;
      sendRuntimeMessage({ type: 'getIdentitySuggestions', url: location.href }, (response) => {
        if (requestId !== panelRequestId || !iconStillFits(input, 'identity')) return;
        const routed = chooseIdentityPanel(response);
        const { host, shadow } = buildPanelHost(document);
        const content = buildPanelContent(document, routed, {
          onSelect: (event, entryId, entry) => {
            if (!isTrustedActivation(event)) return;
            // The exact controls to fill are fixed now, at the user's click, not when the reply
            // comes back.
            const selection = shared.registrationForm.selectionFor(input.getRootNode(), input);
            closePanel();
            if (selection) requestIdentityFill(input, entry || { id: entryId, kind: 'address' }, selection);
          },
          onMore: (event, person) => {
            if (!isTrustedActivation(event)) return;
            closePanel();
            openAddressPicker(input, person, routed.addresses);
          },
          onUnlock: (event) => {
            if (isTrustedActivation(event)) {
              sendRuntimeMessage({ type: 'requestInlineUnlock' });
              closePanel();
            }
          },
        });
        mountPanel(input, host, shadow, content);
      });
    }

    // The address picker of one person row: its linked addresses first, then the others. Choosing
    // one fills the person with that address instead of the default one.
    function openAddressPicker(input, person, addresses) {
      panelRequestId += 1;
      const { linked, others } = personAddressChoices(person, addresses);
      const entries = [...linked, ...others];
      const sectionBefore = {};
      if (linked.length) sectionBefore[linked[0].id] = i18n.t('panelLinkedAddresses');
      if (others.length) sectionBefore[others[0].id] = i18n.t('panelOtherAddresses');
      const routed = entries.length ? { panel: 'entries', entries, sectionBefore } : { panel: 'identityEmpty', entries: [] };
      const { host, shadow } = buildPanelHost(document);
      const content = buildPanelContent(document, routed, {
        onSelect: (event, addressId) => {
          if (!isTrustedActivation(event)) return;
          const selection = shared.registrationForm.selectionFor(input.getRootNode(), input);
          closePanel();
          if (selection) requestIdentityFill(input, person, selection, addressId);
        },
        onUnlock: () => {},
      });
      mountPanel(input, host, shadow, content);
    }

    // The background reads the chosen entry for this exact document and answers with its values
    // (a person with its chosen or default address); they go only into the controls of
    // `selection` (taken at the click), each checked again right before its write
    // (registration-form.js `fillSelection`), never elsewhere.
    // Only the latest selection of this page fills (createIdentityFiller).
    let identityFiller = null;
    function requestIdentityFill(input, entry, selection, addressId) {
      const pageUrl = location.href;
      const scope = input.getRootNode();
      identityFiller = identityFiller || createIdentityFiller({
        send: (message, reply) => sendRuntimeMessage(message, (response) => {
          if (typeof chrome !== 'undefined' && chrome && chrome.runtime) void chrome.runtime.lastError;
          reply(response);
        }),
        profile: (person, address) => shared.registrationForm.personProfile(person, address),
        fill: (chosen, values, stillCurrent) => shared.registrationForm.fillSelection(chosen.anchor.getRootNode(), chosen, values,
          shared.addressForm.setNativeAddressValue, { stillCurrent }),
      });
      identityFiller(entry, selection, addressId, pageUrl,
        () => location.href === pageUrl && identityFeatureOn() && input.isConnected && input.getRootNode() === scope);
    }

    // The card menu of a checkout's number field: every vault card as brand, last four and holder,
    // asked for only now that the user opened it. Choosing a row fills the number, holder, expiry
    // and (when the entry has one) the CVC of that checkout group (card-form.js `fillSelection`).
    function openCardPanel(input) {
      panelRequestId += 1;
      const requestId = panelRequestId;
      const requestedAt = Date.now();
      const pageUrl = location.href;
      sendRuntimeMessage({ type: 'getCardSuggestions', url: pageUrl }, (response) => {
        if (requestId !== panelRequestId || location.href !== pageUrl) return;
        if (revokesCardSelections(response)) cardFiller?.invalidate();
        if (!iconStillFits(input, 'card')) return;
        const routed = chooseCardPanel(response);
        const containsCardRows = routed.panel === 'entries';
        if (containsCardRows && requestedAt <= cardPanelLockedAt) return;
        const { host, shadow } = buildPanelHost(document);
        const content = buildPanelContent(document, routed, {
          onSelect: (event, entryId, entry) => {
            if (!isTrustedActivation(event)) return;
            // The exact controls to fill are fixed now, at the user's click.
            const selection = shared.cardForm.selectionFor(input.getRootNode(), input);
            closePanel();
            if (selection) requestCardFill(input, entry || { id: entryId, kind: 'card' }, selection);
          },
          onUnlock: (event) => {
            if (isTrustedActivation(event)) {
              sendRuntimeMessage({ type: 'requestInlineUnlock' });
              closePanel();
            }
          },
        });
        for (const row of content.rows) row.addEventListener('pointerdown', preserveFieldFocus);
        mountPanel(input, host, shadow, content, containsCardRows);
        if (containsCardRows) openPanel.cardRequestedAt = requestedAt;
      });
    }

    // The background reads the chosen card for this exact document; its values go only into the
    // controls of `selection` (taken at the click), each checked again right before its write.
    let cardFiller = null;
    function requestCardFill(input, entry, selection) {
      const pageUrl = location.href;
      const scope = input.getRootNode();
      cardFiller = cardFiller || createCardFiller({
        send: (message, reply) => sendRuntimeMessage(message, (response) => {
          if (typeof chrome !== 'undefined' && chrome && chrome.runtime) void chrome.runtime.lastError;
          reply(response);
        }),
        fill: (chosen, card, stillCurrent) => {
          const root = chosen.anchor.getRootNode();
          if (root) shared.cardForm.fillSelection(root, chosen, card, shared.addressForm.setNativeAddressValue, { stillCurrent });
          // A page may format the number as it is written ("4242 4242 ..."): compare digits.
          const number = chosen.controls.find((control) => control.kind === 'number');
          if (number && shared.cardForm.numberText(number).replace(/[\s-]/g, '') === card.number) {
            cardFilledNumbers.set(number.node, card.number);
          }
        },
      });
      cardFiller(entry, selection, pageUrl,
        () => location.href === pageUrl && cardFeatureOn() && input.isConnected && input.getRootNode() === scope);
    }

    function togglePanel(input, kind) {
      offerPage?.retire();
      const wasOpenForThisInput = !!(openPanel && openPanel.input === input);
      closePanel();
      if (wasOpenForThisInput) return;
      // A field whose role changed through its attributes alone kept its old icon (attribute
      // changes schedule no sweep): reconcile the icons now instead of opening the old menu.
      if (!iconStillFits(input, kind)) {
        attachIcons();
        return;
      }
      panelAnchor = input;
      if (kind === 'identity') {
        openIdentityPanel(input);
        return;
      }
      if (kind === 'card') {
        openCardPanel(input);
        return;
      }

      const pageUrl = location.href;
      const loginGroup = kind === 'password' ? shared.formDetection.loginGroup(input) : null;
      const isNewPassword = loginGroup?.fresh?.includes(input) || loginGroup?.confirm?.includes(input);
      if (!isNewPassword && !snapshotLoginSelection(input, kind)) return;
      panelRequestId += 1;
      const requestId = panelRequestId;
      // Always re-ask rather than trusting state.lastCredentialList: the vault may have
      // been unlocked since page load, and a stale locked panel is the exact failure
      // Stage 3 shipped and had to fix.
      sendRuntimeMessage({ type: 'getCredentials', url: pageUrl, passwordStep: !!loginGroup && !loginGroup.username }, (response) => {
        // Superseded by a later open, a close or a navigation while we were waiting, or the
        // field became a checkout card field meanwhile.
        if (requestId !== panelRequestId || location.href !== pageUrl || !iconStillFits(input, kind)) return;
        const canFill = snapshotLoginSelection(input, kind);
        if (!canFill && !isNewPassword) return;
        const routed = !canFill && response?.type === 'credentialList'
          ? { panel: 'empty', entries: [] }
          : chooseInlinePanel(response, kind, pageAutofillSettings);
        // Handle for manual verification only (RUN.md) — never used as logic. Identity
        // against `host` is what closePanel/isOwnHost actually rely on. The panel is a
        // list, not a button, so it gets the bare scaffolding — no icon glyph inside it.
        const { host, shadow } = buildPanelHost(document);
        const content = buildPanelContent(document, routed, {
          onSelect: (event, entryId) => {
            // The field may have become a checkout field since the menu opened.
            if (location.href !== pageUrl || !iconStillFits(input, kind)) {
              closePanel();
              return;
            }
            const target = snapshotLoginSelection(input, kind);
            if (target && inlineFill.select(event, entryId, pageUrl, target, Date.now(), sendRuntimeMessage)) {
              closePanel();
            }
          },
          onUnlock: (event) => {
            if (isTrustedActivation(event)) {
              sendRuntimeMessage({ type: 'requestInlineUnlock' });
              closePanel();
            }
          },
        });
        // Clicking the picker row must preserve the field just like clicking its key.
        for (const row of content.rows) row.addEventListener('pointerdown', preserveFieldFocus);
        if (kind === 'password' && isNewPassword) {
          const generateRow = buildGeneratePasswordRow(document, trustedClickHandler(() => {
            sendRuntimeMessage({ type: 'generatePassword', domain: location.hostname, url: location.href }, (genResponse) => {
              // Superseded by a later open, or cancelled by a close, while the request
              // was in flight — same staleness guard the credential fetch above uses, so
              // a delayed response never mutates a panel that is no longer the open one.
              if (requestId !== panelRequestId) return;
              const outcome = classifyGeneratePasswordResponse(genResponse);
              if (outcome.action === 'fill') {
                if (shared.formDetection.isLiveCardField(input)) {
                  closePanel();
                  return;
                }
                writeGeneratedLoginPassword(input.getRootNode(), input, outcome.password);
                showSaveHint(input);
                closePanel();
                return;
              }
              // A locked vault, a missing pairing, or a typed error (including the two
              // Task 11 split apart) must reach the user here — this is the surface they
              // just clicked on — rather than the panel silently closing with nothing to
              // show for it.
              showGeneratePasswordMessage(document, content.root, outcome.message);
            });
          }));
          content.root.appendChild(generateRow);
        }
        mountPanel(input, host, shadow, content);
      });
    }

    const editedLoginPasswords = new WeakMap();
    const inlineWritten = new WeakMap();

    function writeGeneratedLoginPassword(root, input, password) {
      return fillGeneratedPassword(root, input, password, (node, value) => {
        setNativeValue(node, value);
        if (node.value === value) editedLoginPasswords.set(node, passwordFingerprint(state, value));
      });
    }
    function writeInlineValue(input, value, companion) {
      if (companion && input.value && inlineWritten.get(input) !== passwordFingerprint(state, input.value)) return;
      setNativeValue(input, value);
      if (input.value !== value) return false;
      inlineWritten.set(input, passwordFingerprint(state, value));
      return true;
    }
    let loginGesture = null;
    let lastSubmittedLogin = null;

    function trackLoginGesture(event) {
      if (!isUserSubmit(event)) return;
      const origin = event.composedPath?.()[0] || event.target;
      const node = event.type === 'click' ? origin?.closest?.('button, input') : origin;
      if (!node?.form || node.getRootNode() !== event.currentTarget) return;
      if (event.type === 'click') {
        if (!['submit', 'image'].includes(node.type)) return;
        loginGesture = { form: node.form, submitter: node, at: performance.now() };
      } else if (event.type === 'keydown' && (event.key === 'Enter' || event.key === ' ') && !event.repeat) {
        if (['submit', 'image'].includes(node.type)) {
          loginGesture = { form: node.form, submitter: node, at: performance.now() };
        } else if (event.key === 'Enter' && node.tagName === 'INPUT' && ['text', 'email', 'tel', 'password'].includes(node.type)) {
          loginGesture = { form: node.form, submitter: null, at: performance.now() };
        }
      }
    }

    function trackLoginPasswordEdit(event) {
      const input = event.composedPath?.()[0] || event.target;
      if (!isTrustedActivation(event) || input?.getRootNode?.() !== event.currentTarget) return;
      inlineWritten.delete(input);
      if (runsHere('saveBanner') && shared.formDetection.isLoginPasswordControl(input, loginPasswordMemory)
        && !shared.formDetection.isLiveCardField(input) && !shared.formDetection.isOtpControl(input)) {
        editedLoginPasswords.set(input, passwordFingerprint(state, input.value));
      }
    }

    function captureLoginSubmit(event) {
      if (!isUserSubmit(event) || !autofillSettingsReady || !pageAutofillSettings.offerSaveLogin
        || !shared.urlMatch.isHttpsAddressPage(location.href)) return;
      const form = event.target;
      const gesture = loginGesture;
      if (!gesture || gesture.form !== form || performance.now() - gesture.at > 1000
        || (gesture.submitter && event.submitter !== gesture.submitter)) return;
      loginGesture = null;
      if (registrationSaveTarget(form, event.submitter)) return;
      const { username, current, fresh, confirm, ambiguous } = shared.formDetection.loginGroup(form, {
        ...loginPasswordMemory, submitter: event.submitter,
      });
      if (ambiguous || !fresh) return;
      const candidate = fresh.length || confirm.length ? fresh[0] : current;
      if (!candidate || !candidate.value || [...fresh.slice(1), ...confirm].some((node) => node.value !== candidate.value)
        || editedLoginPasswords.get(candidate) !== passwordFingerprint(state, candidate.value)) return;
      lastSubmittedLogin = { username, candidate, at: Date.now() };
      requestSavePrompt(location.href, username?.value || '', candidate.value, state, sendRuntimeMessage,
        undefined, undefined, undefined, true, fresh.length ? current?.value : undefined);
    }

    function bindLoginEvents(root, bind) {
      const method = bind ? 'addEventListener' : 'removeEventListener';
      root[method]('input', trackLoginPasswordEdit, true);
      if (!runsHere('saveBanner')) return;
      root[method]('click', trackLoginGesture, true);
      root[method]('keydown', trackLoginGesture, true);
      root[method]('submit', captureLoginSubmit, true);
    }
    bindLoginEvents(document, true);

    function hasVisibleLoginRejection() {
      const shown = shared.formDetection.isControlShown;
      if ([lastSubmittedLogin?.username, lastSubmittedLogin?.candidate].some((node) =>
        node?.getAttribute('aria-invalid') === 'true' && shown(node))) return true;
      return fieldRoots().some((root) => Array.from(root.querySelectorAll('[role="alert"], [aria-live], .error, .error-message'))
        .slice(0, 32).some((node) => shown(node)
          && shared.formDetection.isLoginRejectionText((node.textContent || '').slice(0, 512))));
    }

    function hasVisibleLoginForm() {
      const detection = shared.formDetection;
      const { cardNodes } = liveCardSets();
      return fieldRoots().some((root) => Array.from(root.querySelectorAll('input'))
        .some((node) => detection.isLoginPasswordControl(node, loginPasswordMemory)
          && !cardNodes.has(node) && !detection.isOtpControl(node) && detection.isControlShown(node)));
    }

    // Only the worker decides whether a submission is pending. The report carries no page data.
    function reportLoginLanding() {
      if (!runsHere('saveBanner') || !shared.urlMatch.isHttpsAddressPage(location.href)) return;
      sendRuntimeMessage({ type: 'loginLandingReady' }, () => void chrome.runtime.lastError);
    }

    function reportLoginLandingAfterMutation() {
      if (Date.now() - (lastSubmittedLogin?.at ?? loginLandingStarted) < 20_000) reportLoginLanding();
    }

    // The registration form whose submit may raise a save prompt, or null: https top frame,
    // save offers on, and a form that has a new-password field. `submitter` is the control that
    // submitted: its text, not any other button of the form, is the "Sign up" evidence.
    function registrationSaveTarget(node, submitter) {
      if (!runsHere('saveBanner') || !pageAutofillSettings.offerSaveLogin
        || !shared.urlMatch.isHttpsAddressPage(location.href)) return null;
      const scope = node.getRootNode();
      const group = shared.formDetection.loginGroup(node, { ...loginPasswordMemory, submitter });
      if (group.current && !group.signup) return null;
      rememberPasswordFields(scope);
      const options = { wasPassword: passwordMemory.wasPassword };
      if (submitter) options.submitter = submitter;
      const form = shared.registrationForm.formFor(scope, node, options);
      return form && form.newPassword ? form : null;
    }

    // After a generated password went into a sign-up form, say that MyPass will offer to save
    // the login on submit. Only where that offer can really come (see registrationSaveTarget).
    function showSaveHint(input) {
      if (!registrationSaveTarget(input, null)) return;
      showSaveHintToast(document, { text: i18n.t('saveHintAfterSubmit'), closeLabel: i18n.t('close') });
    }

    // A user's submit of a registration form asks to save the new login with the form's other
    // values, once the page showed the submit worked (createRegistrationSubmitWatcher). Capture
    // phase, so a page that stops the event or swaps the form on submit is still seen. The login
    // is saved for the page the form was submitted on, not the one the app moved to. A locked
    // vault is not a reason to stay quiet: the prompt itself asks to unlock before it saves.
    function registrationSnapshot(node, submitter) {
      if (!registrationSaveTarget(node, submitter)) return null;
      return snapshotRegistration(node.getRootNode(), node, submitter, { wasPassword: passwordMemory.wasPassword });
    }
    function onRegistrationSubmit(captured, url) {
      requestSavePrompt(url, captured.username, captured.password, state, sendRuntimeMessage,
        undefined, captured.fields, captured.usernameIsEmail);
    }
    const submitWatcher = createRegistrationSubmitWatcher({
      isUserSubmit: (event) => isUserSubmit(event),
      defer: (fn) => setTimeout(fn, 0),
      snapshot: registrationSnapshot,
      propose: onRegistrationSubmit,
      getUrl: () => location.href,
      isShown: (node) => shared.formDetection.isControlShown(node),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (timer) => clearTimeout(timer),
    });
    document.addEventListener('submit', submitWatcher.onSubmit, true);
    document.addEventListener('click', submitWatcher.onClick, true);
    document.addEventListener('keydown', submitWatcher.onKeydown, true);
    if (runsHere('cardCapture')) {
      cardSubmitWatcher = createCardSubmitWatcher({
        document,
        send: (message) => sendRuntimeMessage(message, () => { void chrome.runtime.lastError; }),
        enabled: () => autofillSettingsReady && cardSettings.on()
          && shared.urlMatch.isHttpsAddressPage(location.href),
        isUserSubmit,
        wasFilled: (node, digits) => cardFilledNumbers.get(node) === digits,
      });
      bindCardEvents(document, true);
    }
    // Every value typed or filled into a password field, so a later reveal is recognised.
    document.addEventListener('input', (event) => passwordFieldMemory.observe(event.target), true);
    window.addEventListener('pagehide', submitWatcher.onPageHide, true);
    window.addEventListener('popstate', submitWatcher.onUrlChange, true);
    for (const type of ['load', 'pageshow', 'popstate', 'hashchange', 'focus']) {
      window.addEventListener(type, reportLoginLanding, true);
    }
    document.addEventListener('visibilitychange', reportLoginLanding);
    reportLoginLanding();
    window.addEventListener('hashchange', submitWatcher.onUrlChange, true);

    let addressSnapshot = null;
    // Page sheet priority: passkey, autofill offer, social sign-in, payment card, login save.
    const preemptPageCards = () => {
      socialSaveCardPage?.preempt();
      cardSavePage?.preempt();
      loginSaveSheet?.close();
    };
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (['hostedCardProbe', 'hostedCardCheck', 'hostedCardWrite', 'hostedCardCancel'].includes(message?.type)) {
        if (!hostedCard || _sender?.id !== chrome.runtime.id || _sender.tab) return false;
        hostedCard.handle(message).then(sendResponse, () => sendResponse({}));
        return true;
      }
      if (message?.type === 'cardPickerLocked') {
        if (!IS_TOP_FRAME || _sender?.id !== chrome.runtime.id || _sender.tab
          || _sender.url !== chrome.runtime.getURL('background-loader.js')) return;
        // Without a lock time, the notice covers everything asked for until now.
        const lockedAt = Number.isFinite(message.lockedAt) ? message.lockedAt : Date.now();
        cardPanelLockedAt = Math.max(cardPanelLockedAt, lockedAt);
        cardFiller?.invalidate(lockedAt);
        if (openPanel?.containsCardRows && openPanel.cardRequestedAt <= lockedAt) closePanel();
        return;
      }
      if (message?.type === 'loginSaveSheetReady' || message?.type === 'loginSaveSheetDismiss') {
        if (_sender?.id !== chrome.runtime.id || _sender.tab || _sender.url !== chrome.runtime.getURL('background-loader.js')) return;
        if (message.type === 'loginSaveSheetReady') askForLoginSaveSheet?.();
        else if (typeof message.sheetId === 'string') loginSaveSheet?.close(message.sheetId);
        return;
      }
      if (message?.type === 'cardSaveShow' || message?.type === 'cardSaveDismiss' || message?.type === 'cardSaveRetry') {
        const response = cardSavePage?.handleMessage(message, _sender);
        if (response?.type === 'cardSaveMounted') loginSaveSheet?.close();
        if (response) sendResponse(response);
        return;
      }
      if (message?.type === 'socialSaveCardShow' || message?.type === 'socialSaveCardDismiss'
        || message?.type === 'socialSaveCardRetry') {
        const response = socialSaveCardPage?.handleMessage(message, _sender);
        if (response?.type === 'socialSaveCardMounted') {
          cardSavePage?.preempt();
          loginSaveSheet?.close();
        }
        if (response) sendResponse(response);
        return;
      }
      if (message?.type === 'autofillOfferShow' || message?.type === 'autofillOfferDismiss'
        || (message?.type === 'applyFill' && Object.hasOwn(message, 'autofillOfferId'))) {
        const response = offerPage?.handleMessage(message, _sender, preemptPageCards);
        if (response) sendResponse(response);
        return;
      }
      if (message?.type === 'passkeySheetShow' || message?.type === 'passkeySheetDismiss') {
        if (!passkeySheet || _sender?.id !== chrome.runtime.id || _sender.tab
          || _sender.url !== chrome.runtime.getURL('background-loader.js')) return;
        const { requestId, sheetId } = message;
        if (message.type === 'passkeySheetDismiss') {
          passkeySheet.dismiss({ requestId, sheetId });
        } else if (message.originUrl === location.origin) {
          offerPage?.retire();
          const type = passkeySheet.show(message, preemptPageCards) ? 'passkeySheetShown' : 'passkeySheetUnavailable';
          sendResponse({ type, requestId, sheetId });
        }
        return;
      }
      // The background asks the exact document that raised a prompt (tab, frame, documentId)
      // whether it is still the one on screen before it shows or saves anything. A navigated
      // document has a new documentId, so this never even arrives; the url lets the background
      // also catch a same-document history.pushState to another host. Only the extension's own
      // background can reach this listener, and nothing secret is returned.
      if (message.type === 'promptStillValid') {
        if (_sender && _sender.id !== chrome.runtime.id) return;
        sendResponse({ type: 'ok', url: location.href,
          ...(message.checkLoginRejection && {
            loginRejected: hasVisibleLoginRejection(),
            loginFormPresent: hasVisibleLoginForm(),
            loginLoading: document.readyState !== 'complete',
          }) });
        return;
      }
      if (message.type === 'queryAddressForm') {
        if (_sender?.id !== chrome.runtime.id || window.top !== window
          || !shared.urlMatch.isHttpsAddressPage(location.href) || message.url !== location.href) return;
        // A person fill (message.person) also offers the registration forms a person can fill,
        // first, and drops the address groups such a form already covers.
        const people = pageAutofillSettings.showAddresses && message.person === true
          ? shared.registrationForm.personSelections(document) : [];
        const covered = new Set(people.flatMap((selection) => selection.controls.map((control) => control.node)));
        const groups = (pageAutofillSettings.showAddresses ? shared.addressForm.collect(document) : [])
          .filter((group) => !group.controls.every((control) => covered.has(control.node)));
        addressSnapshot = { challenge: message.challenge, url: location.href, people, groups, at: Date.now() };
        const personForms = people.map((selection, index) => ({
          id: String(index), purpose: 'person', number: index + 1, label: 'person-' + (index + 1),
          fields: selection.controls.length,
          focused: selection.controls.some((control) => control.node === document.activeElement),
        }));
        const addressForms = shared.addressForm.describe(groups, document)
          .map((form, index) => ({ ...form, id: String(people.length + index) }));
        // The background obtains documentId from Chrome's authenticated sender,
        // not from a value supplied by the page or the popup.
        chrome.runtime.sendMessage({ type: 'addressFormReport', challenge: message.challenge,
          forms: [...personForms, ...addressForms] }, () => { void chrome.runtime.lastError; });
        sendResponse({ type: 'ok' });
        return;
      }
      if (message.type === 'applyAddress') {
        if (_sender?.id !== chrome.runtime.id) return;
        const snapshot = addressSnapshot;
        addressSnapshot = null; // one explicit selection can fill only once
        if (!pageAutofillSettings.showAddresses || !shared.urlMatch.isHttpsAddressPage(location.href)
          || window.top !== window || !snapshot || snapshot.challenge !== message.challenge
          || snapshot.url !== location.href || message.url !== location.href
          || Date.now() - snapshot.at > 120000 || !(message.address || message.person)
          || typeof message.groupId !== 'string' || String(Number(message.groupId)) !== message.groupId) {
          sendResponse({ type: 'error', code: 'address_form_changed' });
          return;
        }
        const values = message.person
          ? shared.registrationForm.personProfile(message.person, message.address) : message.address;
        const index = Number(message.groupId);
        if (index < snapshot.people.length) {
          const filled = shared.registrationForm.fillSelection(document, snapshot.people[index], values,
            shared.addressForm.setNativeAddressValue, { stillCurrent: () => snapshot.url === location.href });
          sendResponse(filled ? { type: 'addressFilled', filled } : { type: 'error', code: 'address_no_values' });
          return;
        }
        sendResponse(shared.addressForm.apply(document, snapshot.groups, String(index - snapshot.people.length),
          values, shared.addressForm.setNativeAddressValue, () => snapshot.url === location.href));
        return;
      }

      if (message.type === 'queryTotpCandidate') {
        // Only the top frame replies, or the popup sees multiple frames' responses race —
        // no sendResponse at all here, not a "false" response, so the popup keeps waiting
        // on whichever frame is actually allowed to answer.
        if (!runsHere('totpCandidateQuery')) return;
        sendResponse(buildTotpCandidateQueryResponse(document));
        return;
      }
      if (message.type === 'queryNewPasswordField') {
        if (!runsHere('newPasswordFieldQuery')) return;
        sendResponse(buildNewPasswordFieldQueryResponse(document));
        return;
      }
      if (message.type === 'queryPageIdentifier') {
        if (!runsHere('pageIdentifierQuery')) return;
        const cardNodes = shared.formDetection.checkoutCardNodes(document);
        const found = shared.pageIdentifier.readPageIdentifier(document, {
          isFieldVisible: (input) => !cardNodes.has(input) && isFieldVisible(input),
          findOtpField: (root) => findOtpField(root, cardNodes),
          scoreUsernameLikeness,
        });
        sendResponse(found || { value: '', kind: '' });
        return;
      }
      if (message.type === 'automaticCodeReady') {
        if (_sender?.id === chrome.runtime.id && !_sender.tab
          && _sender.url === chrome.runtime.getURL('background-loader.js')) {
          automaticCodePage.noteLoginFill();
          automaticCodePage.sweepSoon();
        }
        return;
      }
      if (message.type === 'applyFill') {
        if (_sender?.id !== chrome.runtime.id) return;
        offerPage?.retire();
        const target = inlineFill.take(message, location.href, document, Date.now());

        if (!fillTargetMatches(message.url, location.href)) {
          console.warn('MyPass: applyFill rejected — message URL does not match the current page hostname');
          return;
        }
        if (message.inlineRequestId !== undefined) {
          const initialUrl = location.href;
          let passwordWritten = false;
          let usernameWritten = false;
          applyInlineCredential(message, target, document, () => location.href, (input, value, companion) => {
            if (target.kind === 'otp') {
              void writeOneTimeCode(input, value, () => location.href === initialUrl);
            } else if (writeInlineValue(input, value, companion)) {
              if (value === message.password && input.type === 'password') passwordWritten = true;
              else if (value === message.username) usernameWritten = true;
            }
          });
          sendResponse({ passwordWritten, usernameWritten });
          return;
        }
        // See resolveApplyFillTargets for the priority order and for why a
        // `fillTarget: 'newPassword'` message must never fall back to the first password
        // field on the page.
        let scope = document;
        while (scope.activeElement?.shadowRoot && openRoots.includes(scope.activeElement.shadowRoot)) {
          scope = scope.activeElement.shadowRoot;
        }
        let targets = resolveApplyFillTargets(message, target, scope);
        if (scope === document && !Object.values(targets).some(Boolean)) {
          const candidates = openRoots.map((root) => ({ root, targets: resolveApplyFillTargets(message, null, root) }))
            .filter(({ targets }) => Object.values(targets).some(Boolean));
          if (candidates.length === 1) ({ root: scope, targets } = candidates[0]);
        }
        const { usernameInput, passwordInput, otpInput } = targets;
        const initialUrl = location.href;
        // Each write dispatches synchronous events that can change the next target's role.
        const writable = (input) => input && input.isConnected && !shared.formDetection.isLiveCardField(input, document);

        let wroteUsername = false;
        if (message.username && writable(usernameInput) && !shared.formDetection.isOtpControl(usernameInput)) {
          setNativeValue(usernameInput, message.username);
          wroteUsername = usernameInput.value === message.username;
        }
        let wrotePassword = false;
        if (message.password && writable(passwordInput) && location.href === initialUrl
          && !shared.formDetection.isOtpControl(passwordInput)
          && (message.fillTarget === 'newPassword' || shared.formDetection.loginGroup(passwordInput).current === passwordInput)) {
          // A generated password also goes into the form's confirm field.
          if (message.fillTarget === 'newPassword') {
            const written = writeGeneratedLoginPassword(scope, passwordInput, message.password);
            wrotePassword = written.includes(passwordInput);
            if (wrotePassword) showSaveHint(passwordInput);
          } else {
            setNativeValue(passwordInput, message.password);
            wrotePassword = passwordInput.value === message.password;
          }
        }
        if (!wrotePassword && !wroteUsername && message.totp && writable(otpInput)) {
          const filledPage = location.href;
          void writeOneTimeCode(otpInput, message.totp, () => location.href === filledPage);
        }
        sendResponse({ passwordWritten: wrotePassword && message.fillTarget !== 'newPassword', usernameWritten: wroteUsername });
        // Opt-in only. click() is not a trusted user click; some sites ignore it.
        // A generated password (fillTarget newPassword) and a code-only fill do not submit.
        if (wrotePassword) {
          shared.autofillSettings.maybeSubmitFilledLogin(
            passwordInput, pageAutofillSettings, true, message.fillTarget
          );
        }
      }
    });

    function scanTotpBanner() {
      if (!runsHere('totpScan') || !pageAutofillSettings.offerSaveTotp) return;
      const detected = detectTotpCandidateWithPriority(document);
      if (shouldShowTotpBanner(detected, state)) {
        requestTotpPrompt(location.href, detected.candidate, state, detected.priority, sendRuntimeMessage);
      }
    }

    // The one-time code of the step after a login the user filled (shared/automatic-code.js).
    function sharesTopOrigin() {
      try {
        return window.top.location.origin === location.origin;
      } catch {
        return false;
      }
    }
    const automaticCodePage = shared.automaticCode.createPage({
      document, location, send: sendRuntimeMessage, write: writeOneTimeCode,
      enabled: () => autofillSettingsReady && pageAutofillSettings.fillOneTimeCodes === true
        && runsHere('automaticCode') && location.protocol === 'https:' && sharesTopOrigin(),
      find: () => {
        const roots = fieldRoots();
        const target = shared.automaticCode.findTarget(roots, shared);
        if (!target || roots.some((root) => Array.from(root.querySelectorAll('input[type="password"]'))
          .some((node) => node.value && !target.nodes.includes(node) && isFieldVisible(node)
            && shared.formDetection.loginGroup(node).current === node))) return null;
        return target;
      },
    });
    document.addEventListener('input', automaticCodePage.noteEdit, true);
    document.addEventListener('focusin', automaticCodePage.sweepSoon, true);
    document.addEventListener('visibilitychange', automaticCodePage.sweepSoon, true);

    function loadPageAutofillSettings() {
      const key = shared.autofillSettings.AUTOFILL_SETTINGS_KEY;
      const offerKey = 'autofillOfferEnabled';
      let sawOfferChange = false;
      const apply = (value, read = true) => {
        if (read) cardSettings.read(value?.[key]);
        else cardSettings.failed();
        if (!sawOfferChange) {
          offerPage?.setOfferPreference(value?.[offerKey]);
          offerPage?.sweep();
        }
        pageAutofillSettings = shared.autofillSettings.normalizeAutofillSettings(value?.[key]);
        if (!read) pageAutofillSettings.fillOneTimeCodes = false;
        autofillSettingsReady = true;
        attachIcons();
        automaticCodePage.sweep();
        scanTotpBanner();
      };
      const storage = chrome.storage && chrome.storage.local;
      if (!storage || typeof storage.get !== 'function') {
        apply(null, false);
        return;
      }
      storage.get(offerPage ? [key, offerKey] : [key], (stored) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          apply(null, false);
          return;
        }
        apply(stored);
      });
      if (chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== 'local') return;
          if (offerPage && changes[offerKey]) {
            sawOfferChange = true;
            const enabled = changes[offerKey].newValue;
            offerPage.setOfferPreference(enabled);
            if (enabled !== false) offerPage.sweep();
          }
          if (!changes[key]) return;
          cardSettings.read(changes[key].newValue);
          pageAutofillSettings = shared.autofillSettings.normalizeAutofillSettings(changes[key].newValue);
          if (!autofillSettingsReady) return;
          attachIcons();
        });
      }
    }
    loadPageAutofillSettings();

    // A vault row click opens this tab, then asks the app for the login. The popup
    // cannot message a tab it just created (activeTab covers only the tab that was
    // current when the icon was clicked), so this page claims the fill itself.
    // One retry covers the race where document_idle beats the popup's arm message.
    function claimPendingOpenFill(attempt) {
      if (!runsHere('pendingOpenFill')) return;
      sendRuntimeMessage({ type: 'claimPendingFill', url: location.href }, (response) => {
        if (response && response.type === 'none' && attempt < 1) {
          setTimeout(() => claimPendingOpenFill(attempt + 1), 700);
        }
      });
    }
    claimPendingOpenFill(0);

    window.addEventListener('scroll', scheduleSync, { capture: true, passive: true });
    window.addEventListener('resize', scheduleSync, { passive: true });
    // A focus change often follows a layout change the observers cannot see (an accordion, a
    // sticky header, a field revealed by a transition). One cheap re-measure covers it.
    document.addEventListener('focusin', scheduleSync, true);
    // A site's clear button usually appears on the first keystroke by dropping its `hidden`
    // attribute, which no observer here sees (childList only), so the icon would sit on top of
    // it until some other event re-measured. Typing is that event; scheduleSync is rAF-coalesced.
    document.addEventListener('input', scheduleSync, true);

    function isOwnHost(node) {
      if (!node) return false;
      if (openPanel && node === openPanel.host) return true;
      for (const record of attachedIcons.values()) {
        if (node === record.host) return true;
      }
      return false;
    }

    document.addEventListener('click', (event) => {
      if (!openPanel) return;
      // Our own control: let its own handler decide (the icon toggles, a row fills).
      // Identity, not the marker attribute — a page can forge the attribute on its
      // own elements, but it cannot forge a reference to a node we created. This runs
      // in the capture phase (before the icon/panel's own bubble-phase handlers), so
      // returning early here — rather than closing — is what keeps toggle-to-close
      // working: the icon's own click handler still gets to run and close the panel.
      if (isOwnHost(event.target) || event.composedPath?.().some(isOwnHost)) return;
      closePanel();
    }, true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closePanel();
    }, true);

    // A trusted paste or copy of a login MyPass just filled, on a site that is
    // not saved with that item. The text goes to the service worker for the
    // comparison. The page only sees the warning, never the stored secret.
    let securityWarningEl = null;
    function showSecurityWarning(action) {
      const message = i18n.t(action === 'paste' ? 'securityWarningPassword' : 'securityWarningLogin');
      if (securityWarningEl && securityWarningEl.isConnected) {
        securityWarningEl.firstChild.textContent = message;
        return;
      }
      const banner = document.createElement('div');
      banner.setAttribute('role', 'status');
      banner.style.cssText =
        'position:fixed;bottom:16px;left:16px;right:16px;z-index:2147483647;background:#fff7ed;' +
        'color:#9a3412;padding:12px 14px;border-radius:8px;border:1px solid #fdba74;' +
        'font-family:sans-serif;font-size:13px;line-height:1.35;box-shadow:0 2px 8px rgba(0,0,0,0.18);' +
        'display:flex;align-items:center;gap:8px;';
      const text = document.createElement('span');
      text.textContent = message;
      text.style.cssText = 'flex:1;';
      const closeButton = document.createElement('button');
      closeButton.type = 'button';
      closeButton.textContent = i18n.t('dismiss');
      closeButton.style.cssText = 'cursor:pointer;border:0;background:#9a3412;color:#fff;border-radius:6px;padding:4px 8px;';
      closeButton.addEventListener('click', trustedClickHandler(() => {
        banner.remove();
        securityWarningEl = null;
      }));
      banner.appendChild(text);
      banner.appendChild(closeButton);
      (document.body || document.documentElement).appendChild(banner);
      securityWarningEl = banner;
    }
    function reportSecurityUse(action, text, event) {
      if (!isTrustedActivation(event)) return;
      if (typeof text !== 'string' || text.length < securityWatch.SECURITY_MATCH_MIN_LENGTH) return;
      sendRuntimeMessage({
        type: 'checkSecurityUse',
        action: action,
        text: text.slice(0, 500),
        url: location.href
      }, (result) => {
        if (result && result.warn === true) showSecurityWarning(action);
      });
    }
    document.addEventListener('paste', (event) => {
      const data = event.clipboardData && event.clipboardData.getData('text/plain');
      reportSecurityUse('paste', data || '', event);
    }, true);
    document.addEventListener('copy', (event) => {
      const target = event.target;
      const selection = window.getSelection ? String(window.getSelection()) : '';
      const text = securityWatch.textFromCopyTarget(
        target && target.value,
        target && target.selectionStart,
        target && target.selectionEnd,
        selection
      );
      reportSecurityUse('copy', text, event);
    }, true);

    mutationObserver = observeTotpCandidates(
      state, () => {
        attachIcons();
        automaticCodePage.sweep();
        if (autofillSettingsReady) offerPage?.sweep();
        reportLoginLandingAfterMutation();
      }, IS_TOP_FRAME, () => autofillSettingsReady && pageAutofillSettings.offerSaveTotp
    );

    // Social sign-in (shared/social-sign-in.js decides and draws): a trusted click on a "Sign in
    // with ..." button is sent to the service worker, and the button remembered for exactly this
    // host gets a solid ring. A pending observation gets a dashed ring with Remember and
    // Dismiss controls. HTTPS top frame only. The service worker mirrors the app's
    // "Remember social sign-in" setting into storage.local; while it is off nothing is sent and
    // nothing drawn, and a page load still asks (the service worker throttles that to once a
    // minute), so turning it back on is noticed.
    function socialObservationForHost(records, host) {
      return Object.hasOwn(records ?? {}, host) ? records[host] : undefined;
    }

    function onSocialObservationChanged(changes, area) {
      const change = changes?.socialSignInUnconfirmed;
      if (area !== 'local' || !change) return;
      if (!isExtensionContextAlive()) {
        teardownExtensionContext();
        return;
      }
      const { httpsHost, sameObservation } = shared.socialSignIn;
      const host = httpsHost(location.href);
      if (!host) return;
      const before = socialObservationForHost(change.oldValue, host);
      const after = socialObservationForHost(change.newValue, host);
      if (before !== after && !sameObservation(before, after)) socialSaveCardPage?.noteObservationChanged(host);
    }

    function startSocialSignIn() {
      if (!runsHere('socialSignIn') || location.protocol !== 'https:') return;
      const local = chrome.storage && chrome.storage.local;
      const storage = typeof local?.get === 'function' ? {
        get: (keys, callback) => local.get(keys, (stored) => callback(chrome.runtime.lastError ? undefined : stored)),
      } : null;
      if (typeof mypassSocialSaveSheet !== 'undefined') {
        const send = (message) => new Promise((resolve) => {
          if (!isExtensionContextAlive()) {
            teardownExtensionContext();
            resolve(null);
            return;
          }
          sendRuntimeMessage(message, (response) => resolve(chrome.runtime.lastError ? null : response));
        });
        const sheet = mypassSocialSaveSheet.createController({
          document, send, onObservationChanged: () => socialSignInPage?.refresh()
        });
        socialSaveCardPage = createSocialSaveCardPage({
          window, document, location, send, sheet, workerId: chrome.runtime.id,
          workerUrl: chrome.runtime.getURL('background-loader.js'),
          readObservation: (host) => new Promise((resolve) => {
            if (!isExtensionContextAlive()) {
              teardownExtensionContext();
              resolve();
              return;
            }
            if (!storage) {
              resolve();
              return;
            }
            storage.get(['socialSignInUnconfirmed'], (stored) =>
              resolve(socialObservationForHost(stored?.socialSignInUnconfirmed, host)));
          }),
          higherPriorityOpen: () => passkeySheet?.isOpen() === true || offerPage?.isOpen() === true
        });
        socialObservationChanges = chrome.storage?.onChanged;
        socialObservationChanges?.addListener(onSocialObservationChanged);
      }
      socialSignInPage = shared.socialSignIn.startPage({
        window,
        document,
        location,
        storage,
        storageChanged: chrome.storage && chrome.storage.onChanged,
        sendMessage: (message, callback) => sendRuntimeMessage(message, (response) => {
          void chrome.runtime.lastError;
          callback(response);
        }),
        t: (key, substitutions) => i18n.t(key, substitutions),
        now: () => Date.now(),
        onProviderClick(message, clickedAt) {
          if (!socialSaveCardPage) return;
          Object.assign(message, { clickedAt, clickId: crypto.randomUUID() });
          socialSaveCardPage.noteProviderClick(message, clickedAt);
        },
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        requestAnimationFrame: (fn) => requestAnimationFrame(fn),
        cancelAnimationFrame: (id) => cancelAnimationFrame(id),
        ResizeObserver: typeof ResizeObserver === 'function' ? ResizeObserver : null,
        MutationObserver: typeof MutationObserver === 'function' ? MutationObserver : null,
        contextAlive: () => isExtensionContextAlive(),
      });
      socialSaveCardPage?.start();
    }
    startSocialSignIn();

    // The card save sheet after a checkout: HTTPS top frame only. The worker checks the card
    // setting, the pending capture and the landing before it shows anything.
    function startCardSavePage() {
      if (!IS_TOP_FRAME || location.protocol !== 'https:' || typeof mypassCardSaveSheet === 'undefined') return;
      const send = (message) => new Promise((resolve) => {
        if (!isExtensionContextAlive()) {
          teardownExtensionContext();
          resolve(null);
          return;
        }
        sendRuntimeMessage(message, (response) => resolve(chrome.runtime.lastError ? null : response));
      });
      cardSavePage = createCardSavePage({
        window, document, location, send, workerId: chrome.runtime.id,
        workerUrl: chrome.runtime.getURL('background-loader.js'),
        sheet: mypassCardSaveSheet.createController({ document, send }),
        higherPriorityOpen: () => passkeySheet?.isOpen() === true || offerPage?.isOpen() === true
          || socialSaveCardPage?.isOpen() === true
      });
      cardSavePage.start();
    }
    startCardSavePage();

    function startLoginSavePage() {
      if (!IS_TOP_FRAME || location.protocol !== 'https:' || typeof mypassLoginSaveSheet === 'undefined') return;
      const higherPriorityOpen = () => passkeySheet?.isOpen() || offerPage?.isOpen()
        || socialSaveCardPage?.isOpen() || cardSavePage?.isOpen();
      const send = (message) => new Promise((resolve) => {
        if (!isExtensionContextAlive()) {
          teardownExtensionContext();
          resolve(null);
          return;
        }
        sendRuntimeMessage(message, (reply) => resolve(chrome.runtime.lastError ? null : reply));
      });
      const sheet = mypassLoginSaveSheet.createController({ document, send });
      loginSaveSheet = sheet;
      let pageUrl = location.href;
      let revision = 0;
      let inFlight = false;
      let wakePending = false;
      let retryTimer;
      const clearRetry = () => {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      };
      askForLoginSaveSheet = () => {
        if (document.hidden || sheet.isOpen()) return;
        if (inFlight) {
          wakePending = true;
          return;
        }
        clearRetry();
        const requestedAt = revision;
        const requestedUrl = location.href;
        inFlight = true;
        void send({ type: 'loginSaveSheetRequest' }).then((reply) => {
          if (requestedAt !== revision || requestedUrl !== location.href || document.hidden) return;
          if (reply?.type === 'loginSaveSheetWaiting') {
            retryTimer = window.setTimeout(() => askForLoginSaveSheet?.(), 800);
          } else if (reply?.type === 'loginSaveSheet' && !higherPriorityOpen()) {
            sheet.show(reply);
          }
        }).catch(() => {}).finally(() => {
          inFlight = false;
          if (wakePending) {
            wakePending = false;
            askForLoginSaveSheet?.();
          }
        });
      };
      const onPageChange = (event) => {
        if (event.isTrusted !== true) return;
        if (document.hidden || pageUrl !== location.href || event.type === 'pagehide') {
          revision++;
          pageUrl = location.href;
          clearRetry();
          sheet.close();
        }
        if (event.type !== 'pagehide') askForLoginSaveSheet?.();
      };
      const events = [
        [window, 'load'], [window, 'pageshow'], [window, 'pagehide'], [window, 'focus'],
        [window, 'popstate'], [window, 'hashchange'], [window.navigation, 'currententrychange'],
        [document, 'visibilitychange'],
      ];
      for (const [target, type] of events) target?.addEventListener(type, onPageChange);
      disposeLoginSavePage = () => {
        revision++;
        clearRetry();
        for (const [target, type] of events) target?.removeEventListener(type, onPageChange);
        sheet.close();
        loginSaveSheet = null;
        askForLoginSaveSheet = null;
      };
      askForLoginSaveSheet();
    }
    startLoginSavePage();
  }

  if (typeof module !== 'undefined') {
    module.exports = {
      scoreUsernameLikeness, findBestUsernameInput, hostnameMatches, fillTargetMatches, scoreOtpLikeness, findOtpField,
      isFieldVisible, findFillableFields, findLoginForm, resolveFillTargets, resolveApplyFillTargets,
      isNewPasswordCandidate, fillGeneratedPassword, snapshotRegistration, createRegistrationSubmitWatcher, showSaveHintToast,
      createInlineFillIntent, snapshotInlineControl, snapshotLoginSelection, applyInlineCredential, setNativeValue, writeOneTimeCode, createAutofillOfferPage, createSocialSaveCardPage,
      detectOtpauthLink, detectOtpauthText, isBase32Secret, detectManualSetupKey,
      decodeQrFromImage, detectQrCandidate,
      detectTotpCandidateWithPriority, shouldShowTotpBanner,
      classifyGetCredentialsResponse, chooseInlinePanel, chooseIdentityPanel, personAddressChoices, createIdentityFiller, requestSavePrompt, requestTotpPrompt,
      chooseCardPanel, createCardFiller, revokesCardSelections, submittedLoginValues, staleIconInputs, iconKindFits,
      isTrustedActivation, hasLiveUserActivation, isUserSubmit, handleIconActivate, handleEntrySelect, trustedClickHandler,
      buildTotpCandidateQueryResponse, buildNewPasswordFieldQueryResponse, buildGeneratePasswordRow,
      classifyGeneratePasswordResponse, showGeneratePasswordMessage,
      KEY_ICON_PATH_D, buildKeyGlyph, isFieldSpotCovered, hitTesterFor, buildShadowHost, buildIconHost, positionHostToField, fieldControlRects, fieldClipRect, fieldVisualBox, findFieldBox,
      mountParentFor, measurePlacementOffset, settlePlacementOffset, buildSettingsRow,
      buildPanelHost, buildPanelContent, ICON_HOST_STYLE, PANEL_HOST_STYLE,
      panelRingFraction,
      FRAME_FEATURE_POLICY, isFeatureEnabledInFrame, buildMutationSweep, observeTotpCandidates,
      createCardSubmitWatcher, createCardSavePage, createCardSettingsGate,
      isExtensionContextAlive, sendRuntimeMessage,
    };
  }
})();
