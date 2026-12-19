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
  const FIELD_HINTS = [
    ['cvc', words('cvc2?|cvv2?|csc|cid|security code|card code|prüfnummer|kartenprüfnummer|sicherheitscode|код безпеки|код безопасности')],
    ['holder', words('card ?holder|name on (?:the )?card|holder name|karteninhaber|name auf der karte|власник картки|ім я на картці|держатель карты|имя на карте')],
    // Match bare part names as whole hints so "MM / YY" is a combined expiry.
    ['expMonth', /^(?:month|monat|mm|місяць|месяц)$|(?:^| )exp(?:iry|iration)? month(?: |$)/],
    ['expYear', /^(?:year|jahr|yy|yyyy|рік|год)$|(?:^| )exp(?:iry|iration)? year(?: |$)/],
    ['expiry', words('exp(?:iry|iration)?(?: date)?|valid thru|mm yy(?:yy)?|mmyy|gültig bis|ablaufdatum|термін дії|строк дії|срок действия')],
    // "Credit card type" or "Credit card brand" names the card's kind, not its number.
    ['number', words('card ?number|cc ?num(?:ber)?|credit ?card(?: number)?(?! (?:type|brand)(?: |$))|kartennummer|номер картки|номер карты')],
  ];
  const PAY_SELECTOR = 'button, input[type="submit"], input[type="button"], [role="button"]';
  const PAY_TEXT = words('pay|place (?:an? )?order|buy|checkout|check out|bezahlen|zahlungspflichtig bestellen|jetzt kaufen|сплатити|оплатити|оформити замовлення|оплатить|оформить заказ');
  // A wallet button ("Pay with PayPal") or a way back ("Back to checkout") does not submit the card.
  // A way back is a label that leads with it: "Pay now and return to merchant" still pays.
  const WALLET_TEXT = words('paypal');
  const BACK_TEXT = /^(?:go )?(?:back|return|zurück|назад|повернутися|вернуться)(?: |$)/;

  function fieldKind(control) {
    if (!control || !['INPUT', 'SELECT'].includes(control.tagName)) return null;
    if (control.readOnly || control.multiple || formDetection.isEffectivelyDisabled(control)
      || !formDetection.isControlShown(control)) return null;
    if (control.tagName === 'INPUT' && !INPUT_TYPES.has(control.type)) return null;

    let kind = null;
    const tokens = autocompleteTokens(control);
    const token = tokens.find((part) => part.startsWith('cc-'));
    if (token) {
      kind = AUTOCOMPLETE_KINDS[token] || null;
    } else if (tokens.some((part) => part !== 'one-time-code' && NON_CARD_TOKENS.has(part))) {
      // The page says this is a username, email, password, phone, birthday or address field.
      // A one-time-code token alone does not: a page that marks its CVC so stays a checkout.
      return null;
    } else {
      const hints = formDetection.controlHints(control);
      const entry = FIELD_HINTS.find(([, pattern]) => hints.some((hint) => pattern.test(hint)));
      if (entry) kind = entry[0];
    }
    if (control.tagName === 'SELECT' && kind !== 'expMonth' && kind !== 'expYear') return null;
    if (control.type === 'month' && kind !== 'expiry') return null;
    return kind;
  }

  // An autocomplete token that says what a field is, and that it is not a card field: a page that
  // marks a field username, email, a password, a one-time code, a phone number, a birthday or an
  // address part is believed over any name, id or label that looks like a card's.
  const NON_CARD_TOKENS = new Set(['username', 'email', 'current-password', 'new-password', 'one-time-code',
    'tel', 'tel-national', 'tel-local', 'bday', 'bday-day', 'bday-month', 'bday-year', 'postal-code',
    'street-address', 'address-line1', 'address-line2', 'address-line3']);
  // Labels that name a card field on their own, in any form, with no checkout around them. Short
  // codes ("cvc", "cid", "exp") and bare part names ("Month", "MM") are not among them: other forms
  // use them too (a "customer_cid", a "login_exp"), so they count only with card context.
  const CLEAR_CARD_HINT = words('card ?numbers?|cc ?num(?:ber)?|credit ?card|debit ?card|card ?holder(?: name)?'
    + '|name on (?:the )?card|card (?:security |verification )?code|card cvc|card cvv|card ?exp(?:iry|iration)?(?: date)?'
    + '|exp(?:iry|iration) date|expiry|expiration|valid thru'
    + '|kartennummer|karteninhaber|name auf der karte|kartenprüfnummer|prüfnummer|gültig bis|ablaufdatum'
    + '|номер картки|власник картки|ім я на картці|термін дії|строк дії|номер карты|держатель карты|имя на карте|срок действия');
  const SHORT_CARD_HINT = /^(?:cvc2?|cvv2?|csc|cid|exp)$/;

  function autocompleteTokens(control) {
    return (control.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\s+/);
  }

  // Whether a control says it is a card field by itself: a cc-* token, or a clear card label and
  // no explicit non-card token.
  function namesCardRole(control) {
    const tokens = autocompleteTokens(control);
    if (tokens.some((token) => token.startsWith('cc-'))) return true;
    if (tokens.some((token) => NON_CARD_TOKENS.has(token))) return false;
    return formDetection.controlHints(control).some((hint) => CLEAR_CARD_HINT.test(hint));
  }

  // Whether a control is a card field whatever its state: unlike fieldKind, a hidden, disabled,
  // read-only, password-typed or otherwise unfillable control counts too. Used before a login,
  // address or code is read from or written into a control, so a card field never takes one.
  // A short code hint ("cvc" as a whole name) counts only with card context: another control
  // of the same form names itself a card field.
  function hasCardRole(control) {
    if (!control || typeof control.getAttribute !== 'function') return false;
    if (namesCardRole(control)) return true;
    const tokens = autocompleteTokens(control);
    if (tokens.some((token) => NON_CARD_TOKENS.has(token))) return false;
    if (!formDetection.controlHints(control).some((hint) => SHORT_CARD_HINT.test(hint))) return false;
    const form = control.form;
    return !!form && formDetection.formControlList(form)
      .some((peer) => peer !== control && typeof peer.getAttribute === 'function' && namesCardRole(peer));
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

  function find(doc, { isVisible } = {}) {
    const forms = new Map();
    const loose = new Map();
    const looseNumbers = [];
    for (const node of doc.querySelectorAll('input, select')) {
      const kind = fieldKind(node);
      if (!kind || (isVisible && !isVisible(node))) continue;
      const field = { node, kind };
      if (node.form) {
        addField(forms, node.form, field);
      } else {
        for (let parent = node.parentElement; isLooseContainer(parent); parent = parent.parentElement) {
          addField(loose, parent, field);
        }
        if (kind === 'number') looseNumbers.push(node);
      }
    }

    const groups = [];
    for (const [form, fields] of forms) {
      const accepted = groupFields(fields);
      if (accepted) groups.push({ container: form, formElement: form, fields: accepted });
    }
    for (const node of looseNumbers) {
      const ancestors = [];
      let fields = null;
      // Collect the card fields within reach of this number, stopping at another checkout.
      for (let parent = node.parentElement; isLooseContainer(parent) && ancestors.length < PROXIMITY_LEVELS;
        parent = parent.parentElement) {
        const nearby = loose.get(parent);
        if (nearby.filter(({ kind }) => kind === 'number').length > 1) {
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
    return groups;
  }

  function groupFor(doc, node) {
    if (!node) return null;
    const form = node.tagName === 'FORM' ? node : node.form || node.closest?.('form');
    return find(doc).find((group) => group.formElement ? group.formElement === form : formDetection.nodeContains(group.container, node)) || null;
  }

  // Store node references and kinds at the user's selection so later DOM changes can be checked.
  function selectionFor(doc, input) {
    const group = groupFor(doc, input);
    if (!group || !group.fields.some(({ node, kind }) => node === input && kind === 'number')) return null;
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
        || !current.fields.some((field) => field.node === selection.anchor && field.kind === 'number')) break;
      if (!current.fields.some((field) => field.node === node && field.kind === kind)) continue;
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

  function isPayControl(node, group) {
    if (!group) return false;
    const action = node?.closest?.(PAY_SELECTOR);
    if (!action || !formDetection.nodeContains(group.container, action)
      || (action.form && action.form !== group.formElement)
      || formDetection.isEffectivelyDisabled(action) || !formDetection.isControlShown(action)) return false;
    const text = action.tagName === 'INPUT' ? action.value : action.textContent;
    const hints = [text, action.getAttribute('aria-label')]
      .map((hint) => String(hint || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
    return !hints.some((hint) => WALLET_TEXT.test(hint) || BACK_TEXT.test(hint))
      && hints.some((hint) => PAY_TEXT.test(hint));
  }

  // Every control of every checkout group under `root`: the fields the login and registration
  // classifiers must leave alone.
  function cardFieldNodes(root) {
    const nodes = new Set();
    for (const group of find(root)) {
      for (const { node } of group.fields) nodes.add(node);
    }
    return nodes;
  }

  // The same for the controls of one native form that a caller has already collected (the
  // autofill offer scan, which must not query the document again): the form's checkout group as
  // `find` would accept it, from these controls only.
  function formCardFieldNodes(controls) {
    const fields = [];
    for (const node of controls) {
      const kind = fieldKind(node);
      if (kind) fields.push({ node, kind });
    }
    return new Set((groupFields(fields) || []).map(({ node }) => node));
  }

  return { fieldKind, hasCardRole, find, groupFor, selectionFor, expiryValueFor, fillSelection, capture, isPayControl,
    cardFieldNodes, formCardFieldNodes };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassCardForm;
}
