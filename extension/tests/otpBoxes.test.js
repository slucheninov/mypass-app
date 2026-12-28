// One-time codes split over single-character boxes: recognition, decoys and the write.
const assert = require('node:assert/strict');
const test = require('node:test');
const { parseHtml } = require('./miniDom.js');
const otpBoxes = require('../shared/otp-boxes.js');
const { findFillableFields } = require('../shared/form-detection.js');

const box = (attrs = '') => `<input maxlength="1" ${attrs}>`;
const boxes = (count, attrs = '') => Array.from({ length: count }, (_, i) => box(`id="b${i}" ${attrs}`)).join('');
const page = (html) => {
  const doc = parseHtml(html);
  for (const node of doc.querySelectorAll('input')) node.offsetParent = node.parentElement;
  return doc;
};
const found = (html) => otpBoxes.find(page(html));
const values = (doc) => doc.querySelectorAll('input').map((node) => node.value).join('');
const fill = (doc, code, options) => otpBoxes.fill(doc, doc.getElementById('b0'), code, { wait: () => {}, ...options });

test('a run of 4 to 8 boxes with code evidence is one code', () => {
  for (const html of [
    `<form><h1>Enter the verification code</h1><div>${boxes(6, 'inputmode="numeric"')}</div></form>`,
    `<h2>Two-factor authentication</h2><form><div>${boxes(6, 'type="tel"')}</div></form>`,
    `<form>${box('id="b0" autocomplete="one-time-code"')}${boxes(5, 'type="password"')}</form>`,
    `<fieldset><legend>Einmalcode</legend>${boxes(8)}</fieldset>`,
    `<div role="group" aria-label="6-digit code">${boxes(6)}</div>`,
    `<form>${boxes(4, 'name="otp[]"')}</form>`,
    '<form><p>\u041a\u043e\u0434 \u043f\u0456\u0434\u0442\u0432\u0435\u0440\u0434\u0436\u0435\u043d\u043d\u044f</p>' + `<div>${boxes(6)}</div></form>`,
    `<form><p>Enter the one-time PIN we sent</p><div>${boxes(6)}</div></form>`,
    `<form><label>Email<input></label><p>Verification code</p><div>${boxes(3)}<span>-</span>${boxes(3)}</div></form>`,
  ]) assert.equal(found(html).length, 1, html);
});

test('other split fields and unnamed runs are not a code', () => {
  for (const html of [
    `<form><p>Enter your PIN</p><div>${boxes(4)}</div></form>`,
    `<form><p>Card PIN</p><div>${boxes(4, 'type="password"')}</div><p>Verification code sent</p></form>`,
    `<form><label>CVC</label><div>${boxes(4)}</div></form>`,
    `<form><p>Date of birth</p><div>${boxes(8)}</div></form>`,
    `<form><p>Postcode</p><div>${boxes(5)}</div></form>`,
    `<form><p>Postleitzahl</p><div>${boxes(5)}</div></form>`,
    `<form>${boxes(4, 'autocomplete="cc-number"')}</form>`,
    `<form><p>Gift card number</p>${boxes(8)}</form>`,
    `<form>${boxes(6)}</form>`,
    `<form><p>Verification code</p>${boxes(3)}</form>`,
    `<form><p>Verification code</p>${boxes(9)}</form>`,
    `<h1>Two-factor authentication</h1><form><p>Enter your PIN</p><div>${boxes(4)}</div></form>`,
    `<form><p>Verification code</p>${boxes(6, 'readonly')}</form>`,
  ]) assert.deepEqual(found(html), [], html);
});

test('a first box that takes a paste belongs to the run, a separate full field does not', () => {
  const first = (limit) => `<input id="first" autocomplete="one-time-code" ${limit}>`;
  assert.equal(found(`<form>${first('maxlength="6"')}${boxes(5)}</form>`)[0].nodes.length, 6);
  assert.equal(found(`<form>${first('')}${boxes(5)}</form>`)[0].nodes.length, 6);
  assert.deepEqual(found(`<form>${first('maxlength="6"')}<p>Code</p>${boxes(6)}</form>`), []);
});

test('the code is one otp field on the first box and never a password or username', () => {
  const doc = page(`<form><p>Verification code</p>${boxes(6, 'type="password"')}</form>`);
  assert.deepEqual(findFillableFields(doc).map(({ kind, input }) => [kind, input.id]), [['otp', 'b0']]);
});

test('a checkout code or a PIN is not overridden by a one-time-code token', () => {
  const doc = page(`<form><p>ATM PIN</p><fieldset>${boxes(4).replace('id="b0"', 'id="b0" autocomplete="one-time-code"')}</fieldset></form>`);
  assert.equal(otpBoxes.find(doc).length, 0);
});

test('each split code contributes its own icon without exposing its password boxes', () => {
  const doc = page(`<form><p>Verification code</p>${boxes(6, 'type="password"')}</form>
    <form><p>Verification code</p>${boxes(6, 'type="password"').replaceAll('id="b', 'id="c')}</form>`);
  assert.deepEqual(findFillableFields(doc).map(({ kind, input }) => [kind, input.id]), [['otp', 'b0'], ['otp', 'c0']]);
});

test('fill writes one character per box with input events', async () => {
  const doc = page(`<form><p>Verification code</p>${boxes(6)}</form>`);
  const events = [];
  doc.querySelector('form').addEventListener('input', (event) => events.push(event.target.id + event.target.value));
  assert.equal(await fill(doc, '123 456'), true);
  assert.equal(values(doc), '123456');
  assert.deepEqual(events, ['b01', 'b12', 'b23', 'b34', 'b45', 'b56']);
  assert.equal(doc.activeElement.id, 'b5');
});

test('fill refuses a code that does not fit the boxes', async () => {
  const doc = page(`<form><p>Verification code</p>${boxes(5, 'inputmode="numeric"')}</form>`);
  assert.equal(await fill(doc, '123456'), false);
  assert.equal(await fill(doc, '2B3CD'), false);
  assert.equal(values(doc), '');
  const steam = page(`<form><p>Verification code</p>${boxes(5)}</form>`);
  assert.equal(await fill(steam, '2B3CD'), true);
});

test('fill survives a widget that distributes, advances focus or replaces its boxes', async () => {
  const markup = `<form><p>Verification code</p><div>${boxes(6)}</div></form>`;
  const spreading = page(markup);
  spreading.getElementById('b0').addEventListener('input', () => {
    '123456'.split('').forEach((c, i) => { spreading.getElementById('b' + i).value = c; });
  });
  assert.equal(await fill(spreading, '123456'), true);

  const rerendering = page(markup);
  const div = rerendering.querySelector('div');
  div.addEventListener('input', () => {
    const state = div.querySelectorAll('input').map((node) => node.value);
    div.textContent = '';
    for (const node of page(boxesDocument()).querySelectorAll('input')) {
      const fresh = rerendering.createElement('input');
      for (const [name, value] of node.attrs) fresh.setAttribute(name, value);
      fresh.value = state[div.children.length];
      div.appendChild(fresh);
    }
    div.children[Math.min(5, state.filter(Boolean).length)].focus();
  });
  assert.equal(await fill(rerendering, '654321'), true);
  assert.equal(values(rerendering), '654321');
});
const boxesDocument = () => `<div>${boxes(6)}</div>`;

test('fill stops when the boxes become something else or the page moves on', async () => {
  const doc = page(`<form><p>Verification code</p>${boxes(6)}</form>`);
  doc.getElementById('b1').addEventListener('input', () => { doc.querySelector('p').textContent = 'Your PIN'; });
  assert.equal(await fill(doc, '123456'), false);
  assert.equal(values(doc), '12');
  const moved = page(`<form><p>Verification code</p>${boxes(6)}</form>`);
  assert.equal(await fill(moved, '123456', { stillCurrent: () => false }), false);
  assert.equal(values(moved), '');
});
