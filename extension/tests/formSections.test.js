// Which fields of a form an address fill may touch, and phone numbers split over a dialling code
// and a national number.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHtml } = require('./miniDom.js');
const registration = require('../shared/registration-form.js');
const addressForm = require('../shared/address-form.js');
const phoneField = require('../shared/phone-field.js');

const german = {
  fullName: 'Greta Muster', givenName: 'Greta', familyName: 'Muster', addressLine1: 'Musterweg 5',
  city: 'Berlin', postalCode: '10115', countryCode: 'DE', countryName: 'Germany', phone: '+49 30 123456', email: 'greta@example.test',
};
const write = (node, value) => { node.value = value; };
const field = (id, label, ac = '', extra = '') => `<label for="${id}">${label}</label><input id="${id}" autocomplete="${ac}" ${extra}>`;
const block = (prefix, ac = '') => field(prefix + 'given', 'First name', ac && ac + ' given-name')
  + field(prefix + 'family', 'Last name', ac && ac + ' family-name')
  + field(prefix + 'street', 'Street address', ac && ac + ' address-line1')
  + field(prefix + 'city', 'City', ac && ac + ' address-level2')
  + field(prefix + 'zip', 'Postal code', ac && ac + ' postal-code');

function filledBy(html, clicked) {
  const doc = parseHtml(html);
  const selection = registration.selectionFor(doc, doc.getElementById(clicked));
  assert.ok(selection, 'the clicked field belongs to a form');
  registration.fillSelection(doc, selection, german, write);
  return Array.from(doc.querySelectorAll('input, select')).filter((node) => node.value && node.type !== 'checkbox').map((node) => node.id);
}
const ids = (prefix) => ['given', 'family', 'street', 'city', 'zip'].map((id) => prefix + id);

test('an address fill touches only the section of the clicked field', () => {
  const layouts = {
    'shipping and billing tokens': block('s-', 'shipping') + block('b-', 'billing'),
    'section-* tokens': block('s-', 'section-one') + block('b-', 'section-two'),
    'billing first': block('b-', 'billing') + block('s-', 'shipping'),
    'fieldset legends': `<fieldset><legend>Shipping</legend>${block('s-')}</fieldset><fieldset><legend>Billing address</legend>${block('b-')}</fieldset>`,
    'group labels': `<div role="group" aria-label="Lieferadresse">${block('s-')}</div><div role="group" aria-label="Rechnungsadresse">${block('b-')}</div>`,
    headings: `<h2>Delivery address</h2>${block('s-')}<h2>Billing address</h2>${block('b-')}`,
    'headings in wrappers': `<div><div><h3>Ship to</h3></div><div>${block('s-')}</div></div><div><div><h3>Bill to</h3></div><div>${block('b-')}</div></div>`,
    'unnamed containers': `<div>${block('s-')}</div><div>${block('b-')}</div>`,
    'one flat run': block('s-') + block('b-'),
    'only billing is named': `${block('s-')}<h3>Billing address</h3>${block('b-')}`,
    'Cyrillic headings': `<h2>\u0410\u0434\u0440\u0435\u0441\u0430 \u0434\u043e\u0441\u0442\u0430\u0432\u043a\u0438</h2>${block('s-')}<h2>\u041f\u043b\u0430\u0442\u0456\u0436\u043d\u0430 \u0430\u0434\u0440\u0435\u0441\u0430</h2>${block('b-')}`,
  };
  for (const [name, body] of Object.entries(layouts)) {
    assert.deepEqual(filledBy(`<form>${body}</form>`, 's-city'), ids('s-'), name);
    assert.deepEqual(filledBy(`<form>${body}</form>`, 'b-given'), ids('b-'), name);
  }
});

test('one address stays one section, whatever its wrappers', () => {
  const rows = '<h2>Contact</h2>' + field('email', 'Email') + '<h2>Delivery</h2><div><div>' + field('given', 'First name') + '</div><div>'
    + field('family', 'Last name') + '</div></div><div>' + field('street', 'Street address') + '</div><div>' + field('city', 'City') + '</div>';
  assert.deepEqual(filledBy(`<form>${rows}</form>`, 'given'), ['email', 'given', 'family', 'street', 'city']);
});

test('a "billing same as shipping" checkbox neither names a section nor is written', () => {
  const doc = parseHtml(`<form><fieldset><legend>Shipping</legend>${block('s-')}</fieldset>
    <label for="same">Billing address same as shipping</label><input type="checkbox" id="same" checked>
    <fieldset><legend>Billing</legend>${block('b-')}</fieldset></form>`);
  const written = [];
  registration.fillSelection(doc, registration.selectionFor(doc, doc.getElementById('s-city')), german,
    (node, value) => { written.push(node.id); node.value = value; });
  assert.deepEqual(written, ids('s-'));
});

test('a field that moves to the other section while the fill runs is not written', () => {
  const doc = parseHtml(`<form>${block('s-', 'shipping')}${block('b-', 'billing')}</form>`);
  const selection = registration.selectionFor(doc, doc.getElementById('s-given'));
  registration.fillSelection(doc, selection, german, (node, value) => {
    node.value = value;
    if (node.id === 's-given') doc.getElementById('s-city').setAttribute('autocomplete', 'billing address-level2');
  });
  assert.equal(doc.getElementById('s-city').value, '');
  assert.equal(doc.getElementById('s-zip').value, '10115');
});

test('the popup offers each section of a form on its own', () => {
  const doc = parseHtml(`<form><fieldset><legend>Shipping</legend>${block('s-')}</fieldset><fieldset><legend>Billing</legend>${block('b-')}</fieldset></form>`);
  assert.deepEqual(registration.personSelections(doc).map(({ controls }) => controls.map(({ node }) => node.id)), [ids('s-'), ids('b-')]);
  const groups = addressForm.collect(doc);
  assert.deepEqual(groups.map(({ purpose }) => purpose), ['shipping', 'billing']);
  assert.equal(addressForm.apply(doc, groups, '1', german, write).type, 'addressFilled');
  assert.equal(doc.getElementById('s-city').value, '');
  assert.equal(doc.getElementById('b-city').value, 'Berlin');
});

test('a billing fieldset cannot inherit the shipping autocomplete section', () => {
  const doc = parseHtml(`<form><fieldset><legend>Shipping</legend>${block('s-', 'section-order shipping')}</fieldset>
    <fieldset><legend>Billing address</legend>${block('b-')}</fieldset></form>`);
  const groups = addressForm.collect(doc);
  assert.deepEqual(groups.map(({ purpose }) => purpose), ['shipping', 'billing']);
  assert.equal(addressForm.apply(doc, groups, '0', german, write).type, 'addressFilled');
  assert.equal(doc.getElementById('b-city').value, '');
});

test('an unmarked column inherits the section of nearby explicit controls', () => {
  const markup = `<form><div>${field('ship', 'Street address', 'section-shipping address-line1')}${field('s-city', 'City')}</div>
    <div>${field('bill', 'Street address', 'section-billing address-line1')}${field('b-city', 'City')}</div></form>`;
  assert.deepEqual(filledBy(markup, 's-city'), ['ship', 's-city']);
  assert.deepEqual(filledBy(markup, 'b-city'), ['bill', 'b-city']);
});

const dialMenu = (options, attrs = 'autocomplete="tel-country-code"') => `<select id="dial" ${attrs}>${options.map(([value, text, extra = '']) =>
  `<option value="${value}" ${extra}>${text}</option>`).join('')}</select>`;
const phoneForm = (menu, tel = 'tel-national') => `<form>${field('given', 'First name')}${field('family', 'Last name')}${menu}${field('phone', 'Phone', tel, 'type="tel"')}</form>`;

function phoneFill(html, address, inline = true) {
  const doc = parseHtml(html);
  if (inline) registration.fillSelection(doc, registration.selectionFor(doc, doc.getElementById('phone')), address, write);
  else {
    const groups = addressForm.collect(doc);
    addressForm.apply(doc, groups, '0', address, write);
  }
  return [doc.getElementById('dial')?.value, doc.getElementById('phone').value];
}

test('the dialling code is chosen by value, text or data and the number loses it', () => {
  const blank = ['', 'Code'];
  const menus = {
    '+49': [blank, ['+1', '+1'], ['+49', '+49']],
    49: [blank, ['1', '1'], ['49', '49']],
    DE: [blank, ['US', 'US'], ['DE', 'DE']],
    row7: [blank, ['row1', 'United States (+1)'], ['row7', 'Germany (+49)']],
    x2: [blank, ['x1', 'USA', 'data-dial-code="+1"'], ['x2', 'Deutschland', 'data-dial-code="+49"']],
  };
  for (const [value, options] of Object.entries(menus)) {
    assert.deepEqual(phoneFill(phoneForm(dialMenu(options)), german), [value, '30 123456'], value);
  }
});

test('codes several countries share go by the country of the entry', () => {
  const menu = dialMenu([['', '-'], ['US', 'United States (+1)'], ['CA', 'Canada (+1)'], ['RU', 'Russia (+7)'], ['KZ', 'Kazakhstan (+7)']]);
  const fill = (phone, countryCode, countryName) => phoneFill(phoneForm(menu), { ...german, phone, countryCode, countryName });
  assert.deepEqual(fill('+1 613 555 0100', 'CA', 'Canada'), ['CA', '613 555 0100']);
  assert.deepEqual(fill('+1 202 555 0100', 'US', 'United States'), ['US', '202 555 0100']);
  assert.deepEqual(fill('+7 701 555 0100', 'KZ', 'Kazakhstan'), ['KZ', '701 555 0100']);
  assert.deepEqual(fill('+1 202 555 0100', 'DE', 'Germany'), ['', '202 555 0100'], 'no unique match leaves the menu blank');
});

test('a sole option labelled for another country sharing the number code is not selected', () => {
  const menu = dialMenu([['', '-'], ['RU', 'Russia (+7)']]);
  assert.deepEqual(phoneFill(phoneForm(menu), { phone: '8 701 555 0100', countryCode: 'KZ' }), ['', '701 555 0100']);
});

test('a trunk zero is neither doubled nor lost where it belongs to the number', () => {
  const menu = dialMenu([['', '-'], ['+49', '+49'], ['+39', '+39']]);
  const number = (phone, countryCode = 'DE') => phoneFill(phoneForm(menu), { ...german, phone, countryCode, countryName: '' })[1];
  assert.equal(number('+49 (0)30 123456'), '30 123456');
  assert.equal(number('030 123456'), '30 123456');
  assert.equal(number('0049 30 123456'), '30 123456');
  assert.equal(number('+39 06 123456', 'IT'), '06 123456');
});

test('a single phone field keeps the full number and a conflicting dial menu leaves it alone', () => {
  assert.deepEqual(phoneFill(phoneForm('', 'tel'), german), [undefined, '+49 30 123456']);
  assert.deepEqual(phoneFill(phoneForm(dialMenu([['+1', '+1'], ['+44', '+44']])), german), ['+1', '']);
});

test('a NANP territory can use the general +1 option or a more specific option', () => {
  const phone = { phone: '+1 242 555 0100', countryCode: 'BS', countryName: 'Bahamas' };
  const blank = ['', 'Code'];
  const options = [blank, ['+1', '+1'], ['+44', '+44']];
  assert.deepEqual(phoneFill(phoneForm(dialMenu(options)), phone), ['+1', '242 555 0100']);
  assert.deepEqual(phoneFill(phoneForm(dialMenu([...options, ['BS', 'Bahamas (+1 242)']])), phone), ['BS', '555 0100']);
  assert.deepEqual(phoneFill(phoneForm(dialMenu(options)), { ...phone, phone: '242 555 0100' }), ['+1', '242 555 0100']);
});

test('a national-length NANP number keeps its actual area code over the territory default', () => {
  const menu = dialMenu([['', 'Code'], ['+1', '+1'], ['809', 'Dominican Republic (+1 809)'], ['849', 'Dominican Republic (+1 849)']]);
  const address = { countryCode: 'DO', countryName: 'Dominican Republic' };
  const fill = (phone) => phoneFill(phoneForm(menu), { ...address, phone });
  assert.deepEqual(fill('829 555 0100'), ['+1', '829 555 0100']);
  assert.deepEqual(fill('1 849 555 0100'), ['849', '555 0100']);
  assert.deepEqual(fill('555 0100'), ['', '555 0100']);
});

test('country changes populate the dial options before the number is filled', () => {
  const doc = parseHtml(`<form>${block('')}${dialMenu([['', 'Code']])}
    ${field('phone', 'Phone', 'tel-national', 'type="tel"')}${field('country', 'Country', 'country')}</form>`);
  const selection = registration.selectionFor(doc, doc.getElementById('phone'));
  const country = doc.getElementById('country');
  const dial = doc.getElementById('dial');
  registration.fillSelection(doc, selection, german, (node, value) => {
    node.value = value;
    if (node === country) {
      const option = doc.createElement('option');
      option.setAttribute('value', '+49');
      option.textContent = '+49';
      dial.appendChild(option);
    }
  });
  assert.equal(dial.value, '+49');
  assert.equal(doc.getElementById('phone').value, '30 123456');
});

test('a trailing dial control stays with the phone in its own wrapper', () => {
  const doc = parseHtml('<form><div><input id="work"><select id="work-dial"></select></div>'
    + '<div><input id="mobile"><select id="mobile-dial"></select></div></form>');
  const parts = Array.from(doc.querySelectorAll('input, select'), (node) =>
    ({ node, phone: node.tagName === 'INPUT', dial: node.tagName === 'SELECT' }));
  assert.equal(phoneField.dialFor(doc.getElementById('work'), parts)?.id, 'work-dial');
  assert.equal(phoneField.dialFor(doc.getElementById('mobile'), parts)?.id, 'mobile-dial');
});

test('the popup address fill splits the phone too', () => {
  const html = `<form>${block('')}${dialMenu([['', '-'], ['+49', '+49']])}${field('phone', 'Phone', 'tel-national', 'type="tel"')}</form>`;
  assert.deepEqual(phoneFill(html, german, false), ['+49', '30 123456']);
});

test('a code input and a plain country menu are told apart from a dialling code', () => {
  const doc = parseHtml('<form><label for="a">Phone code</label><input id="a"><label for="b">Country</label>'
    + '<select id="b"><option value="DE">Germany</option></select><label for="c">Country calling code</label><input id="c" type="tel"></form>');
  assert.equal(phoneField.isDialControl(doc.getElementById('a')), false);
  assert.equal(phoneField.isDialControl(doc.getElementById('b')), false);
  assert.equal(phoneField.isDialControl(doc.getElementById('c')), true);
});
