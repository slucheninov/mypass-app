// Checkout detection, a node snapshot for filling, and capture without CVC.
var mypassCardForm = (() => {
  const formDetection = typeof require === 'function' ? require('./form-detection.js') : mypassFormDetection;
  const paymentCard = typeof require === 'function' ? require('./payment-card.js') : mypassPaymentCard;

  const PROXIMITY_LEVELS = 6;
  const INPUT_TYPES = new Set(['text', 'tel', 'number', 'month']);
  const AUTOCOMPLETE_KINDS = {
    'cc-number': 'number', 'cc-name': 'holder', 'cc-exp': 'expiry',
    'cc-exp-month': 'expMonth', 'cc-exp-year': 'expYear', 'cc-csc': 'cvc',
  };
  const words = (alternatives) => new RegExp('(?:^| )(?:' + alternatives + ')(?: |$)');
  // Strong hints identify a card role without needing a checkout nearby.
  const CARD_HINTS = [
    ['cvc', words('card (?:security |verification )?code|card cvc|card cvv|kartenprüfnummer|prüfnummer')],
    ['holder', words('card ?holder|name on (?:the )?card|karteninhaber|name auf der karte|власник картки|ім я на картці|держатель карты|имя на карте')],
    ['expMonth', words('(?:card )?exp(?:iry|iration)? month')],
    ['expYear', words('(?:card )?exp(?:iry|iration)? year')],
    ['expiry', words('card exp(?:iry|iration)?(?: date)?|exp date|expiry|expiration|valid thru|gültig bis|ablaufdatum|термін дії|строк дії|срок действия')],
    // "Credit card type" or "Credit card brand" names the card's kind, not its number.
    ['number', words('card ?numbers?|cc ?num(?:ber)?|(?:credit|debit) ?card(?: number)?(?! (?:type|brand)(?: |$))|kartennummer|номер картки|номер карты')],
  ];
  // "CVV (3 digits)" names a card code as clearly as "CVV". "CID" alone can name a customer.
  const CVC_WORD = words('cvc2?|cvv2?|csc');
  const CVC_HINT = /(?:^| )(?:cvc2?|cvv2?|csc|security code|sicherheitscode|код безпеки|код безопасности)(?: |$)|^cid$/;
  const QUALIFIED_CVC_HINT = words('(?:payment|billing) (?:cvc2?|cvv2?|csc|cid)');
  const MONTH_HINT = /^(?:month|monat|mm|місяць|месяц)$/;
  const YEAR_HINT = /^(?:year|jahr|yy|yyyy|рік|год)$/;
  const CHECKOUT_HINTS = [
    ['cvc', CVC_HINT],
    ['holder', words('holder name')],
    // Whole hints so "MM / YY" is a combined expiry.
    ['expMonth', MONTH_HINT],
    ['expYear', YEAR_HINT],
    ['expiry', /^(?:exp|mm yy(?:yy)?|mmyy)$/],
  ];
  const DATE_KINDS = ['expiry', 'expMonth', 'expYear'];
  // A card expiry has no day: a bare Month and Year beside a Day form a date, such as a birthday.
  const DAY_HINT = /^(?:day|dd|tag|день)$/;
  const PAIR_HINTS = { expMonth: YEAR_HINT, expYear: MONTH_HINT };
  const PAY_SELECTOR = 'button, input[type="submit"], input[type="button"], [role="button"]';
  const PAY_TEXT = words('pay|place (?:an? )?order|buy|checkout|check out|bezahlen|zahlungspflichtig bestellen|jetzt kaufen|сплатити|оплатити|оформити замовлення|оплатить|оформить заказ');
  // A wallet button ("Pay with PayPal") or a way back ("Back to checkout") does not submit the card.
  // A way back is a label that leads with it: "Pay now and return to merchant" still pays.
  const WALLET_TEXT = words('paypal');
  const BACK_TEXT = /^(?:go )?(?:back|return|zurück|назад|повернутися|вернуться)(?: |$)/;

  const LOGIN_TOKENS = ['username', 'email', 'current-password', 'new-password'];
  const NON_CARD_TOKENS = new Set([...LOGIN_TOKENS, 'one-time-code',
    'tel', 'tel-national', 'tel-local', 'bday', 'bday-day', 'bday-month', 'bday-year', 'postal-code',
    'street-address', 'address-line1', 'address-line2', 'address-line3']);

  function autocompleteTokens(control) {
    return (control.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\s+/);
  }

  function hintedKind(hints, patterns) {
    return patterns.find(([, pattern]) => hints.some((hint) => pattern.test(hint)))?.[0] || null;
  }

  // Explicit cc-* wins. A label that conflicts with login metadata needs independent checkout
  // evidence, except a masked field clearly labelled as a card code.
  function cardEvidence(node) {
    if (!node || !['INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName)) return null;
    const tokens = autocompleteTokens(node);
    const cc = tokens.find((token) => token.startsWith('cc-'));
    if (cc) return { node, kind: AUTOCOMPLETE_KINDS[cc] || 'card', explicit: true };

    const labels = formDetection.controlLabelHints(node);
    const labelKind = hintedKind(labels, CARD_HINTS) || (labels.some((label) => CVC_WORD.test(label)) ? 'cvc' : null);
    if (labelKind) {
      if (labelKind === 'cvc' && node.type === 'password') return { node, kind: labelKind };
      return tokens.some((token) => LOGIN_TOKENS.includes(token))
        ? { node, loginConflictKind: labelKind } : { node, kind: labelKind };
    }
    const hints = formDetection.controlHints(node, labels);
    if (!tokens.some((token) => NON_CARD_TOKENS.has(token))) {
      // A masked code named as a card code is never a login password, even on a saved-card
      // step that shows the number only as text.
      const kind = hintedKind(hints, CARD_HINTS)
        || (node.type === 'password' && hints.some((hint) => CVC_WORD.test(hint)) ? 'cvc' : null);
      let nearbyKind = hintedKind(hints, CHECKOUT_HINTS);
      // A birthday's Month and Year are never the card's expiry, whatever sits beside them.
      if (DATE_KINDS.includes(nearbyKind) && (formDetection.isBirthdayField(node) || besideDay(node, nearbyKind))) nearbyKind = null;
      return kind || nearbyKind ? { node, kind, nearbyKind } : null;
    }
    // A security-code label or a qualified payment code name needs the checkout number to
    // resolve conflicting metadata. A bare name like "cvv" still yields to "username".
    const codeHints = tokens.includes('one-time-code') ? hints : labels;
    if (codeHints.some((hint) => CVC_HINT.test(hint)) || hints.some((hint) => QUALIFIED_CVC_HINT.test(hint))) {
      return { node, nearbyKind: 'cvc' };
    }
    return null;
  }

  // The group of a bare Month or Year is its fieldset or role=group, otherwise the smallest
  // container that also holds its Year or Month. A Day control in that group makes it a date.
  function besideDay(node, kind) {
    const partner = PAIR_HINTS[kind];
    if (!partner) return false;
    const isDay = (control) => control !== node && control.type !== 'hidden'
      && (autocompleteTokens(control).includes('bday-day') || formDetection.controlHints(control).some((hint) => DAY_HINT.test(hint)));
    const controls = (scope) => Array.from(scope.querySelectorAll?.('input, select') || []);
    const group = node.closest?.('fieldset, [role="group"]');
    if (group) return controls(group).some(isDay);
    for (let parent = node.parentElement; parent && !['BODY', 'HTML'].includes(parent.tagName); parent = parent.parentElement) {
      const scoped = controls(parent);
      if (scoped.some((control) => control !== node && control.type !== 'hidden'
        && formDetection.controlHints(control).some((hint) => partner.test(hint)))) return scoped.some(isDay);
      if (parent.tagName === 'FORM') break;
    }
    return false;
  }

  function fieldKind(node, kind = cardEvidence(node)?.kind) {
    if (!kind || kind === 'card' || !['INPUT', 'SELECT'].includes(node.tagName)) return null;
    if (node.tagName === 'SELECT' && kind !== 'expMonth' && kind !== 'expYear') return null;
    if (node.tagName === 'INPUT' && (!INPUT_TYPES.has(node.type) || (node.type === 'month' && kind !== 'expiry'))) return null;
    return node.readOnly || node.multiple || formDetection.isEffectivelyDisabled(node)
      || !formDetection.isControlShown(node) ? null : kind;
  }

  // A conflicting label still protects the field from login and identity writes. Keep the
  // stricter checkout write policy for unrelated autocomplete, except CVC marked one-time-code.
  function acceptsCardWrite(node, kind) {
    const tokens = autocompleteTokens(node);
    return tokens.some((token) => token.startsWith('cc-'))
      || !tokens.some((token) => NON_CARD_TOKENS.has(token) && !(kind === 'cvc' && token === 'one-time-code'));
  }

  function isNumberControl(node) {
    return node.tagName === 'INPUT' && INPUT_TYPES.has(node.type) && node.type !== 'month';
  }

  function resolveCardLabels(evidence) {
    if (!evidence.some(({ loginConflictKind }) => loginConflictKind)) return evidence;
    // Two conflicting labels cannot corroborate each other. Only count an independently
    // classified, displayed card control, including an explicit cc-* token on a masked input.
    const hasCardPeer = evidence.some(({ node, kind }) => kind && (kind !== 'number' || isNumberControl(node))
      && !['hidden', 'radio', 'checkbox'].includes(node.type) && formDetection.isControlShown(node));
    if (!hasCardPeer) return evidence;
    return evidence.map((field) => field.loginConflictKind ? { ...field, kind: field.loginConflictKind } : field);
  }

  // A card portal can sign in with the card number. A number known only from its label or name
  // is therefore the login beside a password that is not itself a card field, unless the scope
  // holds independent checkout evidence: a cc-* peer, an expiry (a bare Month and Year pair
  // included) or a card code.
  function demoteLoginNumbers(evidence, controls) {
    if (!evidence?.some(({ kind, explicit }) => kind === 'number' && !explicit)) return;
    const cardControls = new Set(evidence.filter(({ kind, nearbyKind, loginConflictKind }) =>
      kind || nearbyKind || loginConflictKind).map(({ node }) => node));
    const loginPassword = controls.some((control) => control.tagName === 'INPUT' && control.type === 'password'
      && !cardControls.has(control));
    const nearby = new Set(evidence.map(({ nearbyKind }) => nearbyKind));
    if (!loginPassword || (nearby.has('expMonth') && nearby.has('expYear'))
      || evidence.some(({ kind, explicit, nearbyKind }) => explicit
        || ['expiry', 'expMonth', 'expYear', 'cvc'].includes(kind) || ['expiry', 'cvc'].includes(nearbyKind))) return;
    for (const field of evidence) {
      if (field.kind === 'number' && !field.explicit) field.kind = null;
    }
  }

  function checkoutFields(evidence, cardNodes, { isVisible, stopAtMultipleNumbers = false } = {}) {
    const candidates = resolveCardLabels(evidence);
    const fillable = (node, kind) => fieldKind(node, kind) && (!isVisible || isVisible(node));
    // A displayed but disabled number can still identify a checkout's masked CVC.
    const numbers = candidates.filter(({ node, kind }) => kind === 'number' && isNumberControl(node)
      && formDetection.isControlShown(node));
    const writableNumbers = numbers.filter(({ node, kind }) => fillable(node, kind));
    if (stopAtMultipleNumbers && writableNumbers.length > 1) return null;
    // A fillable explicit expiry wins over bare date parts. Prefer the number's fieldset only
    // when it supplies a competing bare part, such as a Month/Year pair beside sign-up fields.
    // A combined expiry and a Month/Year pair cover each other, a lone month or year never does.
    const explicit = new Set(candidates.filter(({ node, kind }) =>
      DATE_KINDS.includes(kind) && fillable(node, kind) && acceptsCardWrite(node, kind)).map(({ kind }) => kind));
    const section = (writableNumbers[0] || numbers[0])?.node.closest?.('fieldset');
    const inSection = new Set();
    if (section) {
      for (const { node, nearbyKind } of candidates) {
        if (DATE_KINDS.includes(nearbyKind) && formDetection.nodeContains(section, node) && fillable(node, nearbyKind)) {
          inSection.add(nearbyKind);
        }
      }
    }
    const covers = (roles, role) => roles.has(role)
      || (role === 'expiry' ? roles.has('expMonth') && roles.has('expYear') : roles.has('expiry'));
    const ambiguousDate = (node, role) => DATE_KINDS.includes(role) && (covers(explicit, role)
      || (!!section && !formDetection.nodeContains(section, node) && covers(inSection, role)));
    const fields = [];
    for (const { node, kind, nearbyKind } of candidates) {
      // A masked code is still sensitive beside a disabled number. Bare date parts need a
      // visible checkout anchor so they stay available to ordinary sign-up forms.
      const numberSupportsHint = writableNumbers.length > 0 || (numbers.length > 0 && ['cvc', 'expiry'].includes(nearbyKind));
      const role = kind || (numberSupportsHint && !ambiguousDate(node, nearbyKind) ? nearbyKind : null);
      if (!role) continue;
      cardNodes.add(node);
      if (fillable(node, role)) fields.push({ node, kind: role });
    }
    return fields;
  }

  function groupFields(fields) {
    const kinds = new Set(fields.map((field) => field.kind));
    if (!kinds.has('number') || kinds.size !== fields.length) return null;
    if (kinds.has('expMonth') !== kinds.has('expYear')) {
      return fields.filter(({ kind }) => kind !== 'expMonth' && kind !== 'expYear');
    }
    return fields;
  }

  function addField(groups, container, field) {
    if (!groups.has(container)) groups.set(container, []);
    groups.get(container).push(field);
  }

  function isLooseContainer(node) {
    return node && !['FORM', 'BODY', 'HTML'].includes(node.tagName);
  }

  function inspect(doc, { isVisible } = {}) {
    const cardNodes = new Set();
    const forms = new Map();
    const loose = new Map();
    const looseNumbers = [];
    const evidence = [];
    const looseReach = new Map();
    for (const node of doc?.querySelectorAll?.('input, select, textarea') || []) {
      const field = cardEvidence(node);
      if (!field) continue;
      evidence.push(field);
      if (node.form) {
        addField(forms, node.form, field);
      } else {
        for (let parent = node.parentElement, level = 0; isLooseContainer(parent) && level < PROXIMITY_LEVELS;
          parent = parent.parentElement, level += 1) {
          addField(loose, parent, field);
          looseReach.set(field, parent);
        }
      }
    }
    for (const [form, fields] of forms) demoteLoginNumbers(fields, formDetection.formControlList(form));
    for (const [field, reach] of looseReach) {
      if (field.kind === 'number' && !field.explicit) {
        demoteLoginNumbers(loose.get(reach), Array.from(reach.querySelectorAll('input')));
      }
    }
    for (const field of evidence) {
      const { node } = field;
      if (field.kind) cardNodes.add(node);
      const numberHint = field.kind === 'number' || field.loginConflictKind === 'number';
      if (!node.form && numberHint && fieldKind(node, 'number') && (!isVisible || isVisible(node))) looseNumbers.push(node);
    }

    const groups = [];
    for (const [form, fields] of forms) {
      const accepted = groupFields(checkoutFields(fields, cardNodes, { isVisible }));
      if (accepted) groups.push({ container: form, formElement: form, fields: accepted });
    }
    for (const node of looseNumbers) {
      const ancestors = [];
      let fields = null;
      // Collect the card fields within reach of this number, stopping at another checkout.
      for (let parent = node.parentElement; isLooseContainer(parent) && ancestors.length < PROXIMITY_LEVELS;
        parent = parent.parentElement) {
        const nearby = checkoutFields(loose.get(parent), cardNodes, { isVisible, stopAtMultipleNumbers: true });
        if (!nearby) {
          // A run of separately wrapped number boxes can be a split card field.
          if (fields?.length === 1) fields = null;
          break;
        }
        fields = nearby;
        ancestors.push(parent);
      }
      const accepted = fields && groupFields(fields);
      if (accepted) {
        const container = ancestors.find((parent) => accepted.every(({ node: field }) => formDetection.nodeContains(parent, field)));
        groups.push({ container, formElement: null, fields: accepted });
      }
    }
    return { groups, cardNodes };
  }

  function find(doc, options) {
    return inspect(doc, options).groups;
  }

  function groupFor(doc, node) {
    if (!node) return null;
    const form = node.tagName === 'FORM' ? node : node.form || node.closest?.('form');
    return find(doc).find((group) => group.formElement ? group.formElement === form : formDetection.nodeContains(group.container, node)) || null;
  }

  function numberTarget(group) {
    const number = group?.fields.find(({ kind }) => kind === 'number')?.node;
    return number && acceptsCardWrite(number, 'number') ? number : null;
  }

  // Store node references and kinds at the user's selection so later DOM changes can be checked.
  function selectionFor(doc, input) {
    const group = groupFor(doc, input);
    if (!input || numberTarget(group) !== input) return null;
    return { anchor: input, formElement: group.formElement, container: group.container, controls: group.fields };
  }

  function maxLength(node) {
    if (typeof node.maxLength === 'number') return node.maxLength >= 0 ? node.maxLength : Infinity;
    const attr = node.getAttribute('maxlength');
    return attr && /^\d+$/.test(attr) ? Number(attr) : Infinity;
  }

  const monthNames = new Map();

  function monthNumber(text) {
    if (/^\d{1,2}$/.test(text)) {
      const month = Number(text);
      return month >= 1 && month <= 12 ? month : null;
    }
    if (!text) return null;
    if (!monthNames.size) {
      for (const locale of ['en', 'de', 'uk', 'ru']) {
        for (const month of ['long', 'short']) {
          const formatter = new Intl.DateTimeFormat(locale, { month, timeZone: 'UTC' });
          for (let index = 0; index < 12; index += 1) {
            monthNames.set(foldPart(formatter.format(new Date(Date.UTC(2000, index, 1)))), index + 1);
          }
        }
      }
    }
    return monthNames.get(text) ?? null;
  }

  function yearNumber(text) {
    if (/^\d{2}$/.test(text)) return 2000 + Number(text);
    return /^20\d{2}$/.test(text) ? Number(text) : null;
  }

  function foldPart(text) {
    return text.trim().toLowerCase().replace(/\.$/, '');
  }

  function optionPart(option, kind) {
    const parse = kind === 'expMonth' ? monthNumber : yearNumber;
    // The display text can identify a month even when its value is a site-specific code.
    return parse(foldPart(option.textContent)) ?? parse(foldPart(option.value));
  }

  function usableOption(option) {
    return option.value.trim() !== '' && !formDetection.isEffectivelyDisabled(option);
  }

  function expiryValueFor(node, kind, card) {
    if (!['expiry', 'expMonth', 'expYear'].includes(kind)) return null;
    const { expiryMonth: month, expiryYear: year, expiry } = card;
    const parsed = Number.isInteger(month) && month >= 1 && month <= 12
      && Number.isInteger(year) && year >= 2000 && year <= 2099;
    if (!parsed) {
      const acceptsText = kind === 'expiry' && (node.type === 'text' || node.type === 'tel');
      return acceptsText && expiry && expiry.length <= maxLength(node) ? expiry : null;
    }

    if (node.tagName === 'SELECT') {
      const options = Array.from(node.options);
      const wanted = kind === 'expMonth' ? month : year;
      const matches = options.filter((option) => usableOption(option) && optionPart(option, kind) === wanted);
      if (matches.length !== 1) return null;
      return options.filter((option) => option.value === matches[0].value).length === 1 ? matches[0].value : null;
    }

    const [mm, yy] = paymentCard.formatExpiry({ month, year }).split('/');
    const placeholder = (node.getAttribute('placeholder') || '').trim();
    const limit = maxLength(node);
    let value;
    if (kind === 'expMonth') {
      value = limit === 1 || /^m$/i.test(placeholder) ? String(month) : mm;
    } else if (kind === 'expYear') {
      value = limit === 2 || /^yy$/i.test(placeholder) ? yy : String(year);
    } else if (node.type === 'month') {
      value = year + '-' + mm;
    } else if (node.type === 'number') {
      value = mm + yy;
    } else {
      const shape = /^mm(\s*[./-]\s*|\s*)(yyyy|yy)$/i.exec(placeholder);
      if (shape) value = mm + shape[1] + (shape[2].length === 4 ? year : yy);
      else if (limit === 7) value = mm + '/' + year;
      else if (limit === 4) value = mm + yy;
      else value = mm + '/' + yy;
    }
    return value.length <= limit ? value : null;
  }

  function fillSelection(doc, selection, card, setValue, { stillCurrent } = {}) {
    if (!selection || !card) return 0;
    const values = { number: paymentCard.cardDigits(card.number), holder: card.holder, cvc: card.cvv };
    let written = 0;
    for (const { node, kind } of selection.controls) {
      if (stillCurrent && !stillCurrent()) break;
      // Each write can fire page handlers, so re-check the anchor and each target before writing.
      const current = groupFor(doc, selection.anchor);
      if (!current || current.formElement !== selection.formElement || current.container !== selection.container
        || numberTarget(current) !== selection.anchor) break;
      if (!current.fields.some((field) => field.node === node && field.kind === kind) || !acceptsCardWrite(node, kind)) continue;
      const value = Object.hasOwn(values, kind) ? values[kind] : expiryValueFor(node, kind, card);
      if (typeof value !== 'string' || !value || value.length > maxLength(node) || value === node.value) continue;
      setValue(node, value);
      written += 1;
    }
    return written;
  }

  function readPart(node, kind) {
    if (!node) return null;
    if (node.tagName === 'SELECT') {
      const option = Array.from(node.options).find((candidate) => candidate.selected);
      return option && usableOption(option) ? optionPart(option, kind) : null;
    }
    return (kind === 'expMonth' ? monthNumber : yearNumber)(foldPart(node.value));
  }

  function capture(group) {
    if (!group) return null;
    const controls = Object.fromEntries(group.fields.map(({ node, kind }) => [kind, node]));
    const number = paymentCard.cardDigits(controls.number?.value);
    if (!paymentCard.isPlausibleCardNumber(number)) return null;
    let expiry = paymentCard.parseExpiry(controls.expiry?.value);
    if (!expiry) {
      const month = readPart(controls.expMonth, 'expMonth');
      const year = readPart(controls.expYear, 'expYear');
      if (month !== null && year !== null) expiry = { month, year };
    }
    return {
      number,
      holder: controls.holder ? controls.holder.value.trim() : '',
      expiry: expiry ? paymentCard.formatExpiry(expiry) : '',
    };
  }

  function payControl(node) {
    return node?.closest?.(PAY_SELECTOR);
  }

  function isPayControl(node, group) {
    if (!group) return false;
    const action = payControl(node);
    if (!action || !formDetection.nodeContains(group.container, action)
      || (action.form && action.form !== group.formElement)
      || formDetection.isEffectivelyDisabled(action) || !formDetection.isControlShown(action)) return false;
    const text = action.tagName === 'INPUT' ? action.value : action.textContent;
    const hints = [text, action.getAttribute('aria-label')]
      .map((hint) => String(hint || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
    return !hints.some((hint) => WALLET_TEXT.test(hint) || BACK_TEXT.test(hint))
      && hints.some((hint) => PAY_TEXT.test(hint));
  }

  // The offer already has the browser-associated controls and needs no document-wide scan.
  function formCardFieldNodes(controls) {
    const cardNodes = new Set();
    const evidence = controls.map(cardEvidence).filter(Boolean);
    demoteLoginNumbers(evidence, controls);
    checkoutFields(evidence, cardNodes);
    return cardNodes;
  }

  return { fieldKind, inspect, find, groupFor, numberTarget, selectionFor, expiryValueFor, fillSelection, capture, payControl, isPayControl,
    formCardFieldNodes };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassCardForm;
}
