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

test('split or duplicated number fields are not a checkout group', () => {
  const split = '<label>Card number<input maxlength="4"></label>'.repeat(4);
  for (const doc of [checkout(split), checkout(NUMBER.repeat(2)), parseHtml(`<div>${split}</div>`)]) {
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
    // Supply the layout signal for these visible inputs and adapt miniDom's lowercase selectors.
    for (const input of doc.querySelectorAll('input')) input.offsetParent = input.parentElement;
    for (const root of [doc, doc.querySelector('form')]) {
      const query = root.querySelectorAll.bind(root);
      root.querySelectorAll = (selector) => query(selector.replaceAll('" i]', '"]'));
    }
    const fillable = login.findFillableFields(doc);
    if (doc === explicit) assert.ok(fillable.some(({ kind }) => kind === 'username'));
    assert.ok(fillable.every(({ input }) => !nodes.includes(input)));
  }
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
