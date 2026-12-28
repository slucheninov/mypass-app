const assert = require('node:assert/strict');
const test = require('node:test');
const { parseHtml } = require('./miniDom.js');
const cardForm = require('../shared/card-form.js');
const registration = require('../shared/registration-form.js');
const login = require('../shared/form-detection.js');

const CARD = { number: '4242424242424242', holder: 'Alice', expiry: '08/29', expiryMonth: 8, expiryYear: 2029, cvv: '' };
const NUMBER = '<input id="number" autocomplete="cc-number">';
const HOLDER = '<input id="holder" autocomplete="cc-name">';
const CVC = '<input id="cvc" autocomplete="cc-csc">';
const checkout = (fields) => parseHtml(`<form>${fields}</form>`);
const setValue = (node, value) => { node.value = value; };
const kinds = (group) => group.fields.map(({ kind }) => kind);
const selection = (doc) => cardForm.selectionFor(doc, doc.getElementById('number'));
const fill = (doc, card = CARD) => cardForm.fillSelection(doc, selection(doc), card, setValue, { stillCurrent: () => true });

const EN = ['Card number', 'Name on card', 'Month', 'Year', 'CVC'];
// miniDom has no layout: give every input the offsetParent a rendered control has.
const withLayout = (doc) => {
  for (const input of doc.querySelectorAll('input')) input.offsetParent = input.parentElement;
  return doc;
};
const labelled = (labels) => labels.map((label) => `<label>${label}<input type="text"></label>`).join('');

test('autocomplete cc tokens classify a checkout group', () => {
  const doc = checkout(`${NUMBER}${HOLDER}<input autocomplete="section-checkout billing cc-exp" placeholder="CVC">${CVC}`);
  const groups = cardForm.find(doc);
  assert.equal(groups.length, 1);
  assert.deepEqual(kinds(groups[0]), ['number', 'holder', 'expiry', 'cvc']);
  assert.equal(groups[0].formElement, doc.querySelector('form'));
  assert.equal(cardForm.selectionFor(doc, doc.getElementById('holder')), null);
});

test('localized hints find the number, holder, split expiry and cvc in en, uk, ru, de', () => {
  for (const labels of [
    EN,
    ['Номер картки', 'Власник картки', 'Місяць', 'Рік', 'Код безпеки'],
    ['Номер карты', 'Имя на карте', 'Месяц', 'Год', 'Код безопасности'],
    ['Kartennummer', 'Karteninhaber', 'Monat', 'Jahr', 'Prüfnummer'],
  ]) {
    const groups = cardForm.find(checkout(labelled(labels)));
    assert.equal(groups.length, 1, labels[0]);
    assert.deepEqual(kinds(groups[0]), ['number', 'holder', 'expMonth', 'expYear', 'cvc'], labels[0]);
  }
});

test('a form without a card number field is not a checkout group', () => {
  assert.deepEqual(cardForm.find(checkout(`${HOLDER}${CVC}<input type="email">`)), []);
});

test('duplicated number fields are not a checkout group', () => {
  const five = '<label>Card number<input maxlength="4"></label>'.repeat(5);
  const wide = '<label>Card number<input maxlength="19"></label>'.repeat(4);
  for (const doc of [checkout(five), checkout(wide), checkout(NUMBER.repeat(2)), parseHtml(`<div>${wide}</div>`)]) {
    assert.deepEqual(cardForm.find(doc), []);
    for (const node of doc.querySelectorAll('input')) assert.equal(cardForm.selectionFor(doc, node), null);
  }
});

test('hidden, disabled, read-only and incompatible controls are ignored', () => {
  for (const fields of [
    '<div style="display: none"><input autocomplete="cc-number"></div>',
    '<div hidden><input autocomplete="cc-number"></div>',
    '<input autocomplete="cc-number" disabled>',
    '<fieldset disabled><input autocomplete="cc-number"></fieldset>',
    '<input autocomplete="cc-number" readonly>',
    ...['password', 'hidden', 'checkbox', 'radio'].map((type) => `<input autocomplete="cc-number" type="${type}">`),
  ]) {
    const doc = checkout(fields);
    assert.equal(cardForm.fieldKind(doc.querySelector('input')), null, fields);
    assert.deepEqual(cardForm.find(doc), [], fields);
  }
});

test('no-form checkouts group by the nearest common ancestor of the card fields', () => {
  const doc = parseHtml(`<div id="shell"><div id="checkout"><section>${NUMBER}</section><section>${HOLDER}</section></div><input id="outside"></div>`);
  const [group] = cardForm.find(doc);
  assert.equal(group.container, doc.getElementById('checkout'));
  assert.equal(group.formElement, null);
  assert.deepEqual(selection(doc).controls.map(({ node }) => node.id), ['number', 'holder']);
  assert.equal(cardForm.groupFor(doc, doc.getElementById('outside')), null);
});

test('card fields never enter login or registration detection', () => {
  const plain = checkout(labelled(EN));
  const explicit = checkout(`${NUMBER}${HOLDER}<input autocomplete="cc-exp-month"><input autocomplete="cc-exp-year">
    ${CVC}<input type="email" autocomplete="email"><input autocomplete="new-password" type="password">`);
  assert.equal(registration.find(explicit).length, 1);
  for (const doc of [plain, explicit]) {
    const nodes = cardForm.find(doc)[0].fields.map(({ node }) => node);
    assert.ok(registration.find(doc).every(({ fields }) => fields.every(({ node }) => !nodes.includes(node))));
    withLayout(doc);
    const fillable = login.findFillableFields(doc);
    if (doc === explicit) assert.ok(fillable.some(({ kind }) => kind === 'username'));
    assert.ok(fillable.every(({ input }) => !nodes.includes(input)));
  }
});

test('login and registration capture skip card fields in a mixed checkout and sign-up form', () => {
  const card = '<label>Card number<input type="text" id="number"></label>'
    + '<label>Name on card<input type="text" id="holder"></label>'
    + '<label>Month<input type="text" id="month"></label><label>Year<input type="text" id="year"></label>'
    + '<label>CVC<input type="text" id="cvc"></label>';
  const account = '<label>Email<input type="email" id="email"></label><label>First name<input id="first"></label>'
    + '<input type="password" autocomplete="new-password" id="password"><button type="submit">Create account</button>';
  const ids = (nodes) => nodes.map((node) => node.id);

  const signup = withLayout(parseHtml(`<form>${card}${account}</form>`));
  const cardNodes = cardForm.find(signup)[0].fields.map(({ node }) => node);
  assert.deepEqual(ids(cardNodes), ['number', 'holder', 'month', 'year', 'cvc']);
  const [form] = registration.find(signup);
  assert.deepEqual(ids(form.fields.map(({ node }) => node)), ['email', 'first']);
  const values = { number: '4242424242424242', holder: 'Alice Card', month: '08', year: '2029', cvc: '123',
    email: 'alice@example.test', first: 'Alice', password: 'correct horse' };
  for (const [id, value] of Object.entries(values)) signup.getElementById(id).value = value;
  const captured = JSON.stringify(registration.capture(registration.formFor(signup, signup.getElementById('email'))));
  assert.ok(captured.includes('alice@example.test') && captured.includes('correct horse'));
  for (const id of ['number', 'holder', 'month', 'year', 'cvc']) assert.ok(!captured.includes(values[id]), id);
  assert.equal(registration.formFor(signup, signup.getElementById('month')), null);
  assert.deepEqual(login.findFillableFields(signup).map(({ input, kind }) => `${input.id}:${kind}`),
    ['password:password', 'email:username']);
  // The sensitive-hint refusal is unchanged and still covers the number on its own.
  assert.equal(login.isSensitiveFieldHint(signup.getElementById('number')), true);

  // A sign-in form beside a checkout: no card control becomes the login, so there is none.
  const signin = withLayout(parseHtml(`<form method="post">${card}<input type="password" id="password">
    <button type="submit">Sign in</button></form>`));
  assert.deepEqual(login.findFillableFields(signin).map(({ input }) => input.id), ['password']);
  assert.equal(login.findLoginForm(signin).usernameInput, null);
  const offer = login.findAutofillOfferFields(signin);
  assert.equal(offer.passwordInput.id, 'password');
  assert.equal(offer.usernameInput, null);

  // Without a card number there is no checkout: a bare Month and Year stay registration fields.
  const birthday = withLayout(parseHtml(`<form><label>Month<input type="text" id="month"></label>
    <label>Year<input type="text" id="year"></label>${account}</form>`));
  assert.equal(login.checkoutCardNodes(birthday).size, 0);
  assert.deepEqual(ids(registration.find(birthday)[0].fields.map(({ node }) => node)), ['month', 'year', 'email', 'first']);
});

test('birthday parts on a mixed sign-up and checkout stay identity fields for card and person fills', () => {
  const ids = (nodes) => nodes.map((node) => node.id);
  const birthday = (legend, labels = ['Day', 'Month', 'Year']) => `<fieldset><legend>${legend}</legend>
    <label>${labels[0]}<input type="text" id="day"></label><label>${labels[1]}<input type="text" id="month"></label>
    <label>${labels[2]}<input type="text" id="year"></label></fieldset>`;
  const account = '<label>Email<input type="email" id="email"></label><label>First name<input id="first"></label>'
    + '<input type="password" autocomplete="new-password" id="password"><button type="submit">Create account</button>';
  const combined = `<fieldset><legend>Payment</legend>${NUMBER}<input id="expiry" autocomplete="cc-exp">${CVC}</fieldset>`;
  const split = `<fieldset><legend>Payment</legend><label>Card number<input type="text" id="number"></label>
    <label>Month<input type="text" id="cardMonth"></label><label>Year<input type="text" id="cardYear"></label>
    <label>CVC<input type="text" id="cvc"></label></fieldset>`;
  const cases = [
    // Explicit birthday context, in every language, before a combined cc-exp.
    [birthday('Date of birth'), combined, ['number', 'expiry', 'cvc']],
    [birthday('Geburtsdatum', ['Tag', 'Monat', 'Jahr']), combined, ['number', 'expiry', 'cvc']],
    [birthday('Дата народження', ['День', 'Місяць', 'Рік']), combined, ['number', 'expiry', 'cvc']],
    [birthday('Дата рождения', ['День', 'Месяц', 'Год']), combined, ['number', 'expiry', 'cvc']],
    // An explicit expiry wins over bare parts outside a birthday group.
    [birthday('Your details'), combined, ['number', 'expiry', 'cvc']],
    // A split card expiry in the payment section; the birthday parts stay outside the checkout.
    [birthday('Date of birth'), split, ['number', 'expMonth', 'expYear', 'cvc']],
    [birthday('Your details'), split, ['number', 'expMonth', 'expYear', 'cvc']],
  ];
  for (const [person, payment, expected] of cases) {
    const what = `${person.match(/<legend>(.*?)</)[1]} + ${payment.includes('cc-exp') ? 'cc-exp' : 'split'}`;
    const doc = withLayout(parseHtml(`<form>${account.replace('<input type="password"', person + '<input type="password"')}${payment}</form>`));
    const [group] = cardForm.find(doc);
    assert.deepEqual(kinds(group), expected, what);
    for (const id of ['day', 'month', 'year']) assert.equal(login.isLiveCardField(doc.getElementById(id)), false, `${what}: ${id}`);
    const identity = ids(registration.find(doc)[0].fields.map(({ node }) => node));
    assert.ok(['day', 'month', 'year'].every((id) => identity.includes(id)), `${what}: ${identity}`);

    assert.ok(fill(doc) >= 2, what);
    for (const id of ['day', 'month', 'year']) assert.equal(doc.getElementById(id).value, '', `${what}: card fill wrote ${id}`);
    assert.equal(doc.getElementById('number').value, CARD.number, what);
  }

  // The person fill writes the birthday parts and leaves the card's expiry to the card.
  const doc = withLayout(parseHtml(`<form>${account.replace('<input type="password"', birthday('Date of birth') + '<input type="password"')}${split}</form>`));
  const [person] = registration.personSelections(doc);
  assert.ok(person, 'the form takes a person');
  registration.fillSelection(doc, person, registration.personProfile({ givenName: 'Ada', familyName: 'Lovelace',
    email: 'ada@example.test', birthDate: '1990-03-07' }, null), setValue);
  assert.deepEqual(['day', 'month', 'year'].map((id) => doc.getElementById(id).value), ['07', '03', '1990']);
  assert.deepEqual(['cardMonth', 'cardYear'].map((id) => doc.getElementById(id).value), ['', '']);
  assert.equal(fill(doc), 3);
  assert.deepEqual(['cardMonth', 'cardYear'].map((id) => doc.getElementById(id).value), ['08', '2029']);
  assert.deepEqual(['day', 'month', 'year'].map((id) => doc.getElementById(id).value), ['07', '03', '1990']);
});

test('a Day beside a bare Month and Year marks a date of birth that a card fill never overwrites', () => {
  const ids = (nodes) => nodes.map((node) => node.id);
  const account = '<label>Email<input type="email" id="email"></label>'
    + '<input type="password" autocomplete="new-password" id="password"><button type="submit">Create account</button>';
  const dob = (open, close) => `${open}<label>Day<input type="text" id="day" value="14"></label>
    <label>Month<input type="text" id="month" value="03"></label><label>Year<input type="text" id="year" value="1990"></label>${close}`;
  const payment = (expiry) => `<fieldset><legend>Payment</legend>${NUMBER}${expiry}${CVC}</fieldset>`;
  const cases = [
    // A bare MM/YY is the card's only expiry; the details group has no birthday wording.
    [dob('<fieldset><legend>Your details</legend>', '</fieldset>'), payment('<input id="pe" placeholder="MM/YY">'), ['number', 'expiry', 'cvc']],
    // The expiry lives elsewhere (a hosted frame): an unlabelled Day, Month and Year still are no expiry.
    [dob('<fieldset><legend>Your details</legend>', '</fieldset>'), payment(''), ['number', 'cvc']],
    [dob('<div>', '</div>'), payment(''), ['number', 'cvc']],
    [dob('<div role="group" aria-label="About you">', '</div>'), payment('<input id="pe" placeholder="MM/YY">'), ['number', 'expiry', 'cvc']],
  ];
  for (const [person, card, expected] of cases) {
    const what = `${person.slice(0, 40)} + ${card.includes('MM/YY') ? 'MM/YY' : 'no expiry'}`;
    const doc = withLayout(parseHtml(`<form>${account.replace('<input type="password"', person + '<input type="password"')}${card}</form>`));
    const [group] = cardForm.find(doc);
    assert.deepEqual(kinds(group), expected, what);
    for (const id of ['day', 'month', 'year']) assert.equal(login.isLiveCardField(doc.getElementById(id)), false, `${what}: ${id}`);
    const identity = ids(registration.find(doc)[0].fields.map(({ node }) => node));
    assert.ok(['day', 'month', 'year'].every((id) => identity.includes(id)), `${what}: ${identity}`);
    assert.equal(fill(doc), expected.length - 1, what);
    assert.deepEqual(['day', 'month', 'year'].map((id) => doc.getElementById(id).value), ['14', '03', '1990'], what);
    if (expected.includes('expiry')) assert.equal(doc.getElementById('pe').value, CARD.expiry, what);
  }
});

test('a bare combined expiry and a bare Month and Year pair in the number fieldset cover each other', () => {
  const inside = (expiry) => `<fieldset><legend>Payment</legend>${NUMBER}${expiry}</fieldset>`;
  const combined = '<input id="ce" placeholder="MM/YY">';
  const pair = '<label>Month<input id="cardMonth"></label><label>Year<input id="cardYear"></label>';
  for (const [section, outside, expected, untouched] of [
    [inside(combined), '<div><label>Month<input id="om" value="03"></label><label>Year<input id="oy" value="1990"></label></div>',
      ['number', 'expiry'], ['om', 'oy']],
    [inside(pair), '<div><input id="oe" placeholder="MM/YY" value="03/90"></div>', ['number', 'expMonth', 'expYear'], ['oe']],
  ]) {
    const doc = withLayout(checkout(`${section}${outside}`));
    const before = untouched.map((id) => doc.getElementById(id).value);
    assert.deepEqual(kinds(cardForm.find(doc)[0]), expected, outside);
    assert.equal(fill(doc), expected.length, outside);
    assert.deepEqual(untouched.map((id) => doc.getElementById(id).value), before, outside);
    assert.equal(cardForm.capture(cardForm.find(doc)[0]).expiry, CARD.expiry, outside);
  }
});

test('an explicit month whose year is hidden leaves a usable MM/YY field for fill and capture', () => {
  for (const year of ['<input type="hidden" autocomplete="cc-exp-year">', '<input hidden autocomplete="cc-exp-year">',
    '<input disabled autocomplete="cc-exp-year">']) {
    const doc = checkout(`${NUMBER}<input id="pe" placeholder="MM/YY"><input id="month" autocomplete="cc-exp-month">${year}`);
    assert.deepEqual(kinds(cardForm.find(doc)[0]), ['number', 'expiry'], year);
    assert.equal(fill(doc), 2, year);
    assert.equal(doc.getElementById('pe').value, CARD.expiry, year);
    assert.equal(doc.getElementById('month').value, '', year);
    assert.equal(cardForm.capture(cardForm.find(doc)[0]).expiry, CARD.expiry, year);
  }
  // A complete fillable explicit pair still displaces the bare field.
  const doc = checkout(`${NUMBER}<input id="pe" placeholder="MM/YY"><input autocomplete="cc-exp-month"><input autocomplete="cc-exp-year">`);
  assert.deepEqual(kinds(cardForm.find(doc)[0]), ['number', 'expMonth', 'expYear']);
});

for (const [label, mirror] of [
  ['hidden named', '<input type="hidden" name="card_expiry">'],
  ['hidden cc-exp', '<input type="hidden" autocomplete="cc-exp">'],
  ['disabled', '<input disabled autocomplete="cc-exp">'],
  ['read-only', '<input readonly autocomplete="cc-exp">'],
]) {
  test(`an inactive expiry mirror (${label}) leaves the visible month and year selects usable`, () => {
    const doc = checkout(`${NUMBER}${mirror}
      <label>Month<select id="month"><option value="">Month</option><option value="08">August</option></select></label>
      <label>Year<select id="year"><option value="">Year</option><option value="2029">2029</option></select></label>`);
    assert.equal(fill(doc), 3, mirror);
    assert.equal(cardForm.capture(cardForm.find(doc)[0]).expiry, CARD.expiry, mirror);
  });
}

for (const [label, expiry] of [
  ['a sibling fieldset', '<fieldset><legend>Expiry date</legend><label>Month<input></label><label>Year<input></label></fieldset>'],
  ['a standalone MM/YY field', '<input placeholder="MM/YY">'],
]) {
  test(`bare expiry in ${label} fills and captures outside the number fieldset`, () => {
    const doc = checkout(`<fieldset><legend>Card details</legend>${NUMBER}${HOLDER}</fieldset>${expiry}`);
    assert.ok(fill(doc) >= 3, expiry);
    assert.equal(cardForm.capture(cardForm.find(doc)[0]).expiry, CARD.expiry, expiry);
  });
}

test('a credit card type field is not the number and wallet or back buttons are not pay controls', () => {
  const doc = parseHtml(`<form><label>Credit card type<input id="type"></label>${NUMBER}
    <button>Pay with PayPal</button><button>Back to checkout</button><button>Return to cart</button>
    <button>Pay now</button></form>`);
  assert.equal(cardForm.fieldKind(doc.getElementById('type')), null);
  const [group] = cardForm.find(doc);
  assert.deepEqual(kinds(group), ['number']);
  assert.deepEqual(doc.querySelectorAll('button').map((button) => cardForm.isPayControl(button, group)),
    [false, false, false, true]);
});

test('fill writes digits, holder, expiry in the field\'s shape and cvc only when present', () => {
  for (const [attrs, expiry] of [
    ['', '08/29'], ['maxlength="7"', '08/2029'], ['placeholder="MM / YY"', '08 / 29'],
    ['placeholder="MM/YYYY"', '08/2029'], ['maxlength="4"', '0829'],
    ['type="month"', '2029-08'], ['type="number"', '0829'],
  ]) {
    const doc = checkout(`${NUMBER}${HOLDER}<input id="expiry" autocomplete="cc-exp" ${attrs}>${CVC}`);
    assert.equal(fill(doc), 3);
    assert.equal(doc.getElementById('number').value, CARD.number);
    assert.equal(doc.getElementById('holder').value, 'Alice');
    assert.equal(doc.getElementById('expiry').value, expiry);
    assert.equal(doc.getElementById('cvc').value, '');
    assert.equal(fill(doc, { ...CARD, cvv: '123' }), 1);
    assert.equal(doc.getElementById('cvc').value, '123');
  }

  const options = (values) => ['<option value="">Choose</option>', ...values.map((value) => `<option value="${value}">${value}</option>`)].join('');
  const months = Array.from({ length: 12 }, (_, i) => String(i + 1));
  for (const [values, month, year] of [
    [months.map((value) => value.padStart(2, '0')), '08', '2029'],
    [months, '8', '29'],
    ['January February March April May June July August September October November December'.split(' '), 'August', '29'],
  ]) {
    const doc = checkout(`${NUMBER}<select id="month" autocomplete="cc-exp-month">${options(values)}</select>
      <select id="year" autocomplete="cc-exp-year">${options([year])}</select>`);
    assert.equal(fill(doc), 3);
    assert.equal(doc.getElementById('month').value, month);
    assert.equal(doc.getElementById('year').value, year);
  }
  const doc = checkout(`${NUMBER}<input autocomplete="cc-exp-month"><input id="year" autocomplete="cc-exp-year" maxlength="2">`);
  assert.equal(fill(doc), 3);
  assert.equal(doc.getElementById('year').value, '29');
});

test('unparsed expiry goes only into a combined field that fits', () => {
  const card = { ...CARD, expiry: 'Aug 2029', expiryMonth: null, expiryYear: null };
  const doc = checkout(`${NUMBER}<input id="expiry" autocomplete="cc-exp">`);
  assert.equal(fill(doc, card), 2);
  assert.equal(doc.getElementById('expiry').value, 'Aug 2029');
  const short = checkout(`${NUMBER}<input id="expiry" autocomplete="cc-exp" maxlength="5">`);
  assert.equal(fill(short, card), 1);
  assert.equal(short.getElementById('expiry').value, '');
  const numeric = checkout(`${NUMBER}<input id="expiry" autocomplete="cc-exp" type="number" value="0829">`);
  assert.equal(fill(numeric, card), 1);
  assert.equal(numeric.getElementById('expiry').value, '0829');
  const split = checkout(`${NUMBER}<input id="month" autocomplete="cc-exp-month"><input id="year" autocomplete="cc-exp-year">`);
  assert.equal(fill(split, card), 1);
  assert.equal(split.getElementById('month').value, '');
  assert.equal(split.getElementById('year').value, '');
});

test('fill skips replaced or reclassified controls and stops when the page changed', () => {
  const doc = checkout(`${NUMBER}${HOLDER}${CVC}`);
  const snapshot = selection(doc);
  const holder = doc.getElementById('holder');
  holder.remove();
  const replacement = doc.querySelector('form').appendChild(doc.createElement('input'));
  replacement.setAttribute('autocomplete', 'cc-name');
  const cvc = doc.getElementById('cvc');
  cvc.setAttribute('autocomplete', 'cc-exp');
  assert.equal(cardForm.fillSelection(doc, snapshot, CARD, setValue, { stillCurrent: () => false }), 0);
  assert.equal(cardForm.fillSelection(doc, snapshot, { ...CARD, cvv: '123' }, setValue, { stillCurrent: () => true }), 1);
  assert.equal(replacement.value, '');
  assert.equal(holder.value, '');
  assert.equal(cvc.value, '');

  const short = checkout('<input id="number" autocomplete="cc-number" maxlength="12">');
  assert.equal(fill(short), 0);
  assert.equal(short.getElementById('number').value, '');

  const changed = checkout(`${NUMBER}${HOLDER}`);
  let current = true;
  const count = cardForm.fillSelection(changed, selection(changed), CARD, (node, value) => {
    setValue(node, value);
    current = false;
  }, { stillCurrent: () => current });
  assert.equal(count, 1);
  assert.equal(changed.getElementById('holder').value, '');
});

test('capture returns plausible numbers with MM/YY expiry and never the cvc', () => {
  const doc = checkout(`${NUMBER}${HOLDER}<input autocomplete="cc-exp-month" value="8">
    <input autocomplete="cc-exp-year" value="2029">${CVC}`);
  doc.getElementById('number').value = '4242 4242-4242 4242';
  doc.getElementById('holder').value = 'Alice';
  const cvc = doc.getElementById('cvc');
  cvc.value = '999';
  Object.defineProperty(cvc, 'value', { get() { assert.fail('CVC must never be read during capture'); } });
  assert.deepEqual(cardForm.capture(cardForm.find(doc)[0]), { number: CARD.number, holder: 'Alice', expiry: '08/29' });
  doc.getElementById('number').value = '4242 4242 4242 4241';
  assert.equal(cardForm.capture(cardForm.find(doc)[0]), null);
});

test('every combined expiry shape fill writes is read back by capture', () => {
  for (const attrs of ['', 'maxlength="7"', 'placeholder="MM / YY"', 'placeholder="MM/YYYY"', 'placeholder="MMYYYY"',
    'placeholder="MMYY"', 'maxlength="4"']) {
    const doc = checkout(`${NUMBER}<input id="expiry" autocomplete="cc-exp" ${attrs}>`);
    assert.equal(fill(doc), 2, attrs);
    assert.deepEqual(cardForm.capture(cardForm.find(doc)[0]), { number: CARD.number, holder: '', expiry: '08/29' }, attrs);
  }
});

test('split expiry is used only as a month and year pair', () => {
  const doc = checkout(`${NUMBER}<input id="month" autocomplete="cc-exp-month" value="8">`);
  const [group] = cardForm.find(doc);
  assert.deepEqual(kinds(group), ['number']);
  assert.equal(fill(doc), 1);
  assert.equal(doc.getElementById('month').value, '8');
  assert.equal(cardForm.capture(group).expiry, '');
});

test('pay controls match localized pay text inside the group only', () => {
  const labels = ['Pay now', 'Place order', 'Jetzt bezahlen', 'Сплатити', 'Оплатить', 'Apply coupon'];
  const doc = parseHtml(`<form>${NUMBER}${labels.map((label) => `<button>${label}</button>`).join('')}
    <input type="submit" value="Buy now"><div role="button"><span id="label">Checkout</span></div>
    </form><button>Pay now</button>`);
  const [group] = cardForm.find(doc);
  assert.deepEqual(doc.querySelectorAll('button').map((button) => cardForm.isPayControl(button, group)),
    [true, true, true, true, true, false, false]);
  assert.equal(cardForm.isPayControl(doc.querySelector('input[type="submit"]'), group), true);
  assert.equal(cardForm.isPayControl(doc.getElementById('label'), group), true);
});

test('the autofill offer pairs a split expiry with a select half and never takes a card field', () => {
  const month = (attrs = '') => `<label>Month<select id="month" ${attrs}><option>01</option><option>12</option></select></label>`;
  const year = (attrs = '') => `<label>Year<select id="year" ${attrs}><option>2029</option></select></label>`;
  const monthText = '<label>Month<input type="text" id="month"></label>';
  const yearText = '<label>Year<input type="text" id="year"></label>';
  const signIn = (inside, outside = '') => withLayout(parseHtml(`<form id="f" method="post">
    <label>Card number<input type="text" id="number"></label>${inside}
    <input type="password" id="password"><button type="submit">Sign in</button></form>${outside}`));
  for (const doc of [
    signIn(month() + yearText),
    signIn(monthText + year()),
    // A select half associated from outside the form with form="...".
    signIn(yearText, month('form="f"')),
  ]) {
    assert.deepEqual(kinds(cardForm.find(doc)[0]).sort(), ['expMonth', 'expYear', 'number']);
    const offer = login.findAutofillOfferFields(doc);
    assert.equal(offer.passwordInput.id, 'password');
    assert.equal(offer.usernameInput, null);
  }

  // A CVC that also claims one-time-code is the card's, never the offer's OTP target.
  const cvcCode = withLayout(parseHtml(`<form method="post"><label>Card number<input type="text" id="number"></label>
    <label>CVC<input type="text" id="cvc" autocomplete="one-time-code"></label>
    <label>Email<input type="email" id="email"></label>
    <input type="password" id="password"><button type="submit">Sign in</button></form>`));
  assert.deepEqual(kinds(cardForm.find(cvcCode)[0]), ['number', 'cvc']);
  const offer = login.findAutofillOfferFields(cvcCode);
  assert.equal(offer.otpInput, null);
  assert.equal(offer.usernameInput.id, 'email');
});

test('a pay button whose label goes on to return to the merchant still pays', () => {
  const doc = parseHtml(`<form>${NUMBER}<button aria-label="Pay now and return to merchant">Pay now</button>
    <button>Go back</button><button>Zurück zum Warenkorb</button><button>Pay with PayPal</button></form>`);
  const [group] = cardForm.find(doc);
  assert.deepEqual(doc.querySelectorAll('button').map((button) => cardForm.isPayControl(button, group)),
    [true, false, false, false]);
});

test('a control named after a form member cannot hide the checkout from the offer or the pay check', () => {
  const doc = withLayout(parseHtml(`<form id="f" method="post"><label>Card number<input type="text" id="number"></label>
    <label>Month<select id="month"><option>01</option></select></label><label>Year<input type="text" id="year"></label>
    <input type="hidden" name="elements"><input type="hidden" name="contains">
    <input type="password" id="password"><button type="submit">Sign in</button><button type="button" id="pay">Pay now</button></form>`));
  const form = doc.getElementById('f');
  // What Chromium does: a named control shadows the form's own member of that name.
  for (const name of ['elements', 'contains']) {
    Object.defineProperty(form, name, { value: doc.querySelector(`input[name="${name}"]`), configurable: true });
  }
  assert.equal(login.formControlList(form).length, 8);
  const offer = login.findAutofillOfferFields(doc);
  assert.equal(offer.passwordInput.id, 'password');
  assert.equal(offer.usernameInput, null);
  const [group] = cardForm.find(doc);
  assert.equal(cardForm.isPayControl(doc.getElementById('pay'), group), true);
});

test('a card role counts for a read value whatever the control state, a bare part name only in a checkout', () => {
  const doc = parseHtml(`<form><input id="disabled" autocomplete="cc-number" disabled>
    <input id="hidden" type="hidden" name="card_number"><input id="cvc" type="password" autocomplete="cc-csc">
    <label>Card security code<input id="code" readonly></label>
    <label>Month<input id="month"></label><input id="cid" name="cid"><input id="email" type="email" name="email"></form>`);
  const role = (id) => login.isLiveCardField(doc.getElementById(id));
  assert.deepEqual(['disabled', 'hidden', 'cvc', 'code', 'month', 'cid', 'email'].map(role),
    [true, true, true, true, false, true, false]);
});

test('short card codes in login names are not card roles; an explicit non-card token wins', () => {
  const doc = parseHtml(`<form><label>Customer ID<input id="a" name="customer_cid"></label>
    <input id="b" name="login_exp"><input id="c" name="customer_cid" autocomplete="username">
    <input id="d" name="login_exp" autocomplete="username"><input id="e" name="cvc">
    <input id="f" name="card_number" autocomplete="username"><input id="g" type="password" name="password"></form>
    <form><input id="number" autocomplete="cc-number"><input id="cvc" name="cvc"><input id="cid" name="cid">
    <input id="user" name="cvv" autocomplete="username"><label>Name on card<input id="holder"></label></form>`);
  const role = (id) => login.isLiveCardField(doc.getElementById(id));
  // No card context and no clear card label: login names keep their values.
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(role), [false, false, false, false, false, false, false]);
  // cc-* and clear labels count alone; whole short codes count beside a card field; username wins.
  assert.deepEqual(['number', 'cvc', 'cid', 'user', 'holder'].map(role), [true, true, true, false, true]);

  // An ordinary login named customer_cid saves its username.
  const { submittedLoginValues } = require('../content.js');
  const page = withLayout(parseHtml(`<form><label>Customer ID<input id="user" name="customer_cid" autocomplete="username"></label>
    <input type="password" id="password"></form>`));
  const found = login.findLoginForm(page);
  assert.equal(found.usernameInput.id, 'user');
  found.usernameInput.value = 'C-1001';
  found.passwordInput.value = 'pw';
  assert.deepEqual(submittedLoginValues(found, login.checkoutCardNodes(page)), { username: 'C-1001', password: 'pw' });
});

test('a password-masked CVC is never a login password, for the icons or the offer', () => {
  const doc = withLayout(parseHtml(`<form method="post"><label>Email<input type="email" id="email"></label>
    <input type="password" id="cvc" autocomplete="cc-csc"><button type="submit">Pay</button></form>`));
  assert.deepEqual(login.findFillableFields(doc).map(({ input }) => input.id), ['email']);
  assert.equal(login.findLoginForm(doc), null);
  assert.equal(login.findAutofillOfferFields(doc), null);
  assert.equal(login.isLiveCardField(doc.getElementById('cvc')), true);
  assert.equal(login.isLiveCardField(doc.getElementById('email')), false);
});

test('a saved-card step with a labelled masked CVC and no number input never becomes a login', () => {
  const { submittedLoginValues } = require('../content.js');
  for (const control of [
    '<label>CVV (3 digits)<input type="password" id="cvc" value="123"></label>',
    '<label>Enter your CVC<input type="password" id="cvc" name="code" value="123"></label>',
    '<label for="cvc">Card verification</label><input type="password" id="cvc" name="cvv" value="123">',
    '<input type="password" id="cvc" name="card_cvv" placeholder="3 digits" value="123">',
  ]) {
    const doc = withLayout(parseHtml(`<form method="post"><p>Visa ending in 4242</p>${control}
      <button type="submit">Pay now</button></form>`));
    const cvc = doc.getElementById('cvc');
    assert.equal(login.isLiveCardField(cvc), true, control);
    assert.deepEqual(login.findFillableFields(doc), [], control);
    assert.equal(login.findLoginForm(doc), null, control);
    assert.equal(login.findAutofillOfferFields(doc), null, control);
    const retained = { form: cvc.form, usernameInput: null, passwordInput: cvc };
    assert.equal(submittedLoginValues(retained, login.checkoutCardNodes(doc)), null, control);
    assert.deepEqual(cardForm.find(doc), [], control);
  }

  // A generic Security code label keeps the contextual rule, and genuine logins keep their password.
  const generic = withLayout(parseHtml(`<form><label>Security code<input type="password" id="code"></label></form>`));
  assert.equal(login.isLiveCardField(generic.getElementById('code')), false);
  const signin = withLayout(parseHtml(`<form><label>Email<input type="email" id="user"></label>
    <label>Password<input type="password" id="password"></label><button type="submit">Sign in</button></form>`));
  const found = login.findLoginForm(signin);
  assert.deepEqual([found.usernameInput.id, found.passwordInput.id], ['user', 'password']);
});

test('a labelled masked CVV with new-password metadata stays out of login discovery and submit capture', () => {
  const { submittedLoginValues } = require('../content.js');
  const doc = withLayout(checkout(`<p>Visa ending in 4242</p><label>CVV (3 digits)
    <input type="password" id="code" autocomplete="new-password" value="123"></label><button>Pay</button>`));
  const code = doc.getElementById('code');
  const retained = { form: code.form, usernameInput: null, passwordInput: code };
  assert.deepEqual({
    fields: login.findFillableFields(doc).map(({ input }) => input.id),
    login: login.findLoginForm(doc)?.passwordInput?.id ?? null,
    submitted: submittedLoginValues(retained, login.checkoutCardNodes(doc)),
  }, { fields: [], login: null, submitted: null });
});

test('a labelled card number with conflicting autocomplete still protects its expiry and CVC', () => {
  const doc = withLayout(checkout(`<label>Card number<input type="text" autocomplete="tel" id="number"></label>
    <label>Month<select id="month"><option>08</option></select></label>
    <label>Year<input type="text" id="year"></label>
    <label>CVC<input type="text" id="cvc" autocomplete="one-time-code"></label>
    <input type="password" id="password">`));
  const offer = login.findAutofillOfferFields(doc);
  assert.equal(offer.passwordInput.id, 'password');
  assert.deepEqual([offer.usernameInput?.id, offer.otpInput?.id], [undefined, undefined]);
  assert.deepEqual(kinds(cardForm.find(doc)[0]), ['number', 'expMonth', 'expYear', 'cvc']);
  assert.equal(selection(doc), null, 'the conflicting tel field is not a card fill destination');
  for (const id of ['number', 'month', 'year', 'cvc']) assert.equal(login.isLiveCardField(doc.getElementById(id)), true, id);
});

test('a masked code with a qualified CVV name beside the number never enters login or registration', () => {
  const { submittedLoginValues } = require('../content.js');
  for (const [name, attrs] of [['payment_cvv', ''], ['billing_cvv', 'autocomplete="current-password"']]) {
    const doc = withLayout(checkout(`${NUMBER}<label>Email<input type="email" id="user"></label>
      <input type="password" id="code" name="${name}" ${attrs} value="123">
      <button>Create account</button>`));
    const passwordInput = doc.getElementById('code');
    const retained = { form: passwordInput.form, usernameInput: doc.getElementById('user'), passwordInput };
    assert.equal(submittedLoginValues(retained, login.checkoutCardNodes(doc)), null, name);
    assert.equal(login.findLoginForm(doc), null, name);
    assert.equal(login.findAutofillOfferFields(doc), null, name);
    assert.equal(registration.find(doc).length, 0, name);
  }
});

test('a bare Security code label stays an OTP outside checkout', () => {
  const doc = withLayout(checkout(`<label>Security code<input id="code" autocomplete="one-time-code"></label>`));
  const code = doc.getElementById('code');
  assert.equal(login.isLiveCardField(code), false);
  assert.equal(login.findOtpField(doc), code);
});

test('a card-number label alone does not override an explicit login identifier', () => {
  const { resolveApplyFillTargets, submittedLoginValues } = require('../content.js');
  for (const [label, type, token] of [
    ['Card number', 'text', 'username'],
    ['Library card number', 'text', 'username'],
    ['Email or card number', 'email', 'email'],
  ]) {
    const doc = withLayout(checkout(`<label>${label}<input type="${type}" autocomplete="${token}" id="user" value="member-7"></label>
      <input type="password" id="password" value="test-password">`));
    const user = doc.getElementById('user');
    const found = login.findLoginForm(doc);
    assert.equal(found.usernameInput?.id, user.id, label);
    assert.equal(resolveApplyFillTargets({ type: 'applyFill' }, null, doc).usernameInput?.id, user.id, label);
    assert.equal(login.isLiveCardField(user), false, label);
    assert.deepEqual(submittedLoginValues(found, login.checkoutCardNodes(doc)), { username: 'member-7', password: 'test-password' });
    assert.deepEqual(cardForm.find(doc), [], label);
  }
});

test('a sign-in identifier labelled as a card number stays the login beside a password', () => {
  const { resolveApplyFillTargets, submittedLoginValues } = require('../content.js');
  for (const tag of ['form', 'section']) {
    for (const [label, name] of [['Card number', 'login'], ['Phone or card number', 'id'], ['Номер картки', 'cardNumber']]) {
      const doc = withLayout(parseHtml(`<${tag} method="post"><label>${label}<input type="text" id="user" name="${name}"
        value="4242424242424242"></label><label>Password<input type="password" id="password" value="pw"></label>
        <button type="submit">Sign in</button></${tag}>`));
      const what = `${tag}: ${label}`;
      const user = doc.getElementById('user');
      assert.equal(login.isLiveCardField(user), false, what);
      assert.deepEqual(cardForm.find(doc), [], what);
      const found = login.findLoginForm(doc);
      assert.equal(found?.usernameInput?.id, 'user', what);
      assert.equal(resolveApplyFillTargets({ type: 'applyFill' }, null, doc).usernameInput?.id, 'user', what);
      assert.deepEqual(submittedLoginValues(found, login.checkoutCardNodes(doc)),
        { username: '4242424242424242', password: 'pw' }, what);
    }
  }

  // Independent checkout evidence (an expiry, a CVC or a cc-* peer) still makes it a checkout.
  for (const peer of ['<label>Expiry date<input id="peer"></label>', '<label>CVC<input id="peer"></label>',
    '<input id="peer" autocomplete="cc-name">']) {
    const doc = withLayout(checkout(`<label>Card number<input type="text" id="number"></label>${peer}
      <input type="password" id="password">`));
    assert.equal(login.isLiveCardField(doc.getElementById('number')), true, peer);
    assert.equal(kinds(cardForm.find(doc)[0])[0], 'number', peer);
  }
  // Without a password field, a card number label alone is still a checkout.
  assert.equal(cardForm.find(checkout('<label>Card number<input type="text" id="number"></label>')).length, 1);
});

test('a card label alone does not override explicit account password metadata', () => {
  for (const token of ['current-password', 'new-password']) {
    const doc = withLayout(checkout(`<label>Card number<input id="user" type="text" autocomplete="username"></label>
      <label>Name auf der Karte<input id="password" type="password" autocomplete="${token}"></label>`));
    const password = doc.getElementById('password');
    const found = login.findLoginForm(doc);
    assert.equal(found?.passwordInput?.id, 'password', token);
    assert.equal(found?.usernameInput?.id, 'user', token);
    assert.equal(login.isLiveCardField(password), false, token);
  }
});

test('independent card fields support the role of a card label with conflicting login metadata', () => {
  for (const tag of ['form', 'section']) {
    const doc = withLayout(parseHtml(`<${tag}><label>Card number<input type="text" id="number" autocomplete="username"></label>
      <label>Expiry date<input type="text" id="expiry"></label><label>Month<input type="text" id="month"></label>
      <label>Year<select id="year"><option>2029</option></select></label>
      <label>Security code<input id="code" autocomplete="one-time-code"></label>
      <label>Card security code<input type="password" id="masked" autocomplete="current-password"></label>
      <input type="password" id="password"></${tag}>`));
    const role = (id) => login.isLiveCardField(doc.getElementById(id));
    // The explicit expiry wins, so the bare Month and Year beside it are no card parts.
    assert.deepEqual(['number', 'expiry', 'month', 'year', 'code', 'masked', 'password'].map(role),
      [true, true, false, false, true, true, false], tag);
    assert.deepEqual(kinds(cardForm.find(doc)[0]), ['number', 'expiry', 'cvc'], tag);
    assert.equal(selection(doc), null, tag);
  }
});

test('hidden inputs and payment choices do not turn a Security code OTP into a CVC', () => {
  for (const cardHint of [
    '<input type="hidden" name="credit_card_id">',
    '<input type="text" hidden name="credit_card_id">',
    '<label>Pay by credit card<input type="radio" name="method"></label>',
    '<label>Pay by credit card<input type="checkbox" name="method"></label>',
  ]) {
    const doc = withLayout(checkout(`${cardHint}
      <label>Security code<input type="text" id="code" autocomplete="one-time-code"></label>
      <input type="password" id="password">`));
    const code = doc.getElementById('code');
    assert.equal(login.findOtpField(doc)?.id, 'code', cardHint);
    assert.equal(login.findAutofillOfferFields(doc).otpInput, code, cardHint);
    assert.equal(login.isLiveCardField(code), false, cardHint);
  }
});

test('an address fill skips a control that turned into a card field during the fill', () => {
  const addressForm = require('../shared/address-form.js');
  const doc = withLayout(parseHtml(`<form><input id="name" autocomplete="name"><input id="org" autocomplete="organization">
    <input id="street" autocomplete="address-line1"></form>`));
  const written = [];
  const result = addressForm.apply(doc, addressForm.collect(doc), '0',
    { fullName: 'Example Person', organization: 'Example Ltd', addressLine1: '12 Example Street' }, (node, value) => {
      node.value = value;
      written.push(node.id);
      // The page relabels the organization field as the card's holder name after the first write.
      if (node.id === 'name') doc.getElementById('org').setAttribute('aria-label', 'Name on card');
    });
  assert.deepEqual(written, ['name', 'street']);
  assert.equal(result.filled, 2);
});

test('a card fill skips a target the page marks as a login field during the fill', () => {
  const doc = checkout(`${NUMBER}${HOLDER}<input id="cvc" name="cvc" autocomplete="cc-csc">`);
  const snapshot = selection(doc);
  const written = [];
  const count = cardForm.fillSelection(doc, snapshot, { ...CARD, cvv: '123' }, (node, value) => {
    node.value = value;
    written.push(node.id);
    // After the number is written the page turns the CVC box into its username field.
    if (node.id === 'number') doc.getElementById('cvc').setAttribute('autocomplete', 'username');
  }, { stillCurrent: () => true });
  assert.deepEqual(written, ['number', 'holder']);
  assert.equal(count, 2);
  assert.equal(doc.getElementById('cvc').value, '');
});

const splitBoxes = (lengths, attrs = () => '') =>
  lengths.map((length, i) => `<input id="p${i}" maxlength="${length}" ${attrs(i)}>`).join('');
const splitValues = (doc) => doc.querySelectorAll('input').filter((node) => /^p/.test(node.id)).map((node) => node.value);

test('a 4-4-4-4 or 4-6-5 run is one card number, filled and captured as a whole', () => {
  const amex = { ...CARD, number: '378282246310005', cvv: '1234' };
  for (const [lengths, card, expected] of [
    [[4, 4, 4, 4], CARD, ['4242', '4242', '4242', '4242']],
    [[4, 4, 4, 4], amex, ['3782', '8224', '6310', '005']],
    [[4, 6, 5], amex, ['3782', '822463', '10005']],
  ]) {
    for (const markup of [
      `<form><div>${splitBoxes(lengths, () => 'autocomplete="cc-number"')}</div>${CVC}</form>`,
      `<form><label>Card number</label><div>${splitBoxes(lengths)}</div>${CVC}</form>`,
      `<form><fieldset><legend>Kartennummer</legend>${splitBoxes(lengths, (i) => `aria-label="Teil ${i + 1} von ${lengths.length}"`)}</fieldset>${CVC}</form>`,
      `<div><div>${splitBoxes(lengths, (i) => i ? '' : 'aria-label="Card number"')}</div><div>${CVC}</div></div>`,
    ]) {
      const doc = parseHtml(markup);
      const { groups, cardNodes } = cardForm.inspect(doc);
      assert.equal(groups.length, 1, markup);
      assert.deepEqual(kinds(groups[0]), ['number', 'cvc'], markup);
      const first = doc.getElementById('p0');
      assert.equal(cardForm.numberTarget(groups[0]), first);
      for (const node of doc.querySelectorAll('input')) assert.ok(cardNodes.has(node));
      const chosen = cardForm.selectionFor(doc, first);
      cardForm.fillSelection(doc, chosen, card, setValue);
      assert.deepEqual(splitValues(doc), expected, markup);
      assert.equal(cardForm.capture(cardForm.find(doc)[0]).number, card.number);
      assert.equal(cardForm.numberText(cardForm.find(doc)[0].fields[0]), card.number);
    }
  }
});

test('a split number is not filled with digits that do not fit its boxes', () => {
  const doc = parseHtml(`<form><div>${splitBoxes([4, 6, 5], () => 'autocomplete="cc-number"')}</div></form>`);
  assert.equal(cardForm.fillSelection(doc, cardForm.selectionFor(doc, doc.getElementById('p0')), CARD, setValue), 0);
});

test('a run whose boxes mean something else is not a split number', () => {
  for (const markup of [
    `<form><label>Card number<input maxlength="4"></label><label>PIN<input maxlength="4"></label><label>Year<input maxlength="4"></label><label>Zip<input maxlength="4"></label></form>`,
    `<form><label>Gift card number</label><div>${splitBoxes([4, 4, 4, 4])}</div></form>`,
    `<form><div>${splitBoxes([4, 4, 4, 4])}</div></form>`,
    `<form><label>Card number</label><div>${splitBoxes([4, 4, 4])}</div></form>`,
  ]) {
    const doc = parseHtml(markup);
    assert.ok(cardForm.find(doc).every((group) => !group.fields.some(({ parts }) => parts)), markup);
  }
});

test('split card capture requires each interior box to be complete', () => {
  const doc = parseHtml(`<form><div>${splitBoxes([4, 4, 4, 4], () => 'autocomplete="cc-number"')}</div></form>`);
  const pieces = ['378', '2822', '4631', '0005'];
  pieces.forEach((value, index) => { doc.getElementById('p' + index).value = value; });
  const [group] = cardForm.find(doc);
  assert.ok(group?.fields[0].parts);
  assert.equal(cardForm.capture(group), null);
});

test('a replaced box ends a split fill', () => {
  const doc = parseHtml(`<form><div>${splitBoxes([4, 4, 4, 4], () => 'autocomplete="cc-number"')}</div></form>`);
  const chosen = cardForm.selectionFor(doc, doc.getElementById('p0'));
  const written = cardForm.fillSelection(doc, chosen, CARD, (node, value) => {
    node.value = value;
    if (node.id === 'p1') doc.getElementById('p3').setAttribute('autocomplete', 'cc-csc');
  });
  assert.equal(written, 2);
});

test('a gift or loyalty card number leaves the real card group alone and stays protected', () => {
  for (const other of [
    '<label>Gift card number<input id="other"></label><label>Gift card PIN<input></label>',
    '<label>Gift card security code<input id="other"></label>',
    '<label>Loyalty card number<input id="other"></label>',
    '<label>Kundenkartennummer<input id="other"></label>',
    '<label>Nummer der Geschenkkarte<input id="other"></label>',
    '<label>Номер картки лояльності<input id="other"></label>',
    '<label>Номер подарочной карты<input id="other"></label>',
    '<label>Card number<input id="other" name="giftCardNumber"></label>',
    '<fieldset><legend>Gift card</legend><label>Card number<input id="other"></label></fieldset>',
  ]) {
    for (const own of [`${NUMBER}${CVC}`, '<label>Card number<input id="number"></label><label>CVC<input id="cvc"></label>']) {
      const doc = checkout(other + own);
      const { groups, cardNodes } = cardForm.inspect(doc);
      assert.equal(groups.length, 1, other);
      assert.deepEqual(groups[0].fields.map(({ node }) => node.id), ['number', 'cvc'], other);
      assert.ok(cardNodes.has(doc.getElementById('other')), other);
      fill(doc);
      assert.equal(doc.getElementById('other').value, '');
    }
  }
  assert.deepEqual(cardForm.find(checkout('<label>Gift card number<input></label>')), []);
  // Two unqualified numbers stay ambiguous.
  assert.deepEqual(cardForm.find(checkout(`${NUMBER}<label>Card number<input></label>`)), []);
});

test('a loyalty card number beside a password is still that login', () => {
  const doc = withLayout(checkout('<label>Loyalty card number<input id="login" type="text"></label><input type="password">'));
  assert.equal(cardForm.inspect(doc).cardNodes.size, 0);
  assert.equal(login.findFillableFields(doc).find(({ kind }) => kind === 'username').input.id, 'login');
});
