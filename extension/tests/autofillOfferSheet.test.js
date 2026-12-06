const assert = require('node:assert/strict');
const test = require('node:test');
const { t } = require('../shared/i18n.js');
const { harness: sheetHarness, click, key } = require('./pageSheetHarness.js');
const { createController } = require('../shared/autofill-offer-sheet.js');

const row = { selectionId: 'private-a', title: '<img src=x>', username: 'alice' };
const second = { selectionId: 'private-b', title: 'Work', username: 'bob' };
const model = {
  sheetId: 'sheet', origin: 'https://example.com', pageUrl: 'https://example.com/login',
  hostname: 'example.com', deadlineMs: 3000, rows: [row]
};
const harness = (options) => sheetHarness(createController, options);
const action = (action, selectionId) => ({
  type: 'autofillOfferAction', sheetId: model.sheetId, action, ...(selectionId && { selectionId })
});

test('one row uses a primary action without stealing focus; multiple rows are ordered actions', () => {
  const h = harness();
  assert.equal(h.controller.show(model), true);
  assert.equal(h.host.shadowRoot, null);
  assert.equal(h.document.activeElement, h.prior);
  const dialog = h.shadow.querySelector('[role="dialog"]');
  assert.match(dialog.querySelector('h2').textContent, /example\.com/);
  assert.ok(!h.shadow.textContent.includes(row.title));
  assert.ok(!h.shadow.textContent.includes(row.username));
  assert.match(h.shadow.adoptedStyleSheets[0].cssText, /::before\s*\{\s*content: attr\(data-label\)/);
  assert.deepEqual(dialog.querySelectorAll('bdi').map((node) => node.getAttribute('data-label')), [row.title, row.username]);
  assert.equal(dialog.querySelector('img'), null);
  assert.ok(!h.document.documentElement.textContent.includes(row.username));
  const signIn = h.button('autofillOfferSignIn');
  assert.equal(signIn.getAttribute('aria-label'), [t('autofillOfferSignIn'), row.title, row.username].join(', '));
  signIn.focus();
  assert.equal(key(signIn, 'Tab').defaultPrevented, undefined);
  h.elapsed(499);
  click(signIn);
  h.elapsed(1);
  click(signIn, false);
  assert.deepEqual(h.sent, []);
  click(signIn);
  assert.deepEqual(h.sent, [action('signIn', row.selectionId)]);
  assert.equal(h.document.activeElement, h.prior);
  assert.equal(h.pendingFrames, 0);
  assert.equal(h.pendingTimers, 0);
  assert.equal(h.observers[0].targets.size, 0);

  const multi = harness();
  assert.equal(multi.controller.show({ ...model, rows: [row, second] }), true);
  for (const candidate of [row, second]) {
    assert.ok(!multi.shadow.textContent.includes(candidate.title));
    assert.ok(!multi.shadow.textContent.includes(candidate.username));
  }
  assert.deepEqual(multi.shadow.querySelectorAll('button.candidate').map((node) => node.getAttribute('aria-label')),
    [[row.title, row.username].join(', '), [second.title, second.username].join(', ')]);
  multi.elapsed(500);
  click(multi.button(second.title, true));
  assert.deepEqual(multi.sent, [action('signIn', second.selectionId)]);
});

test('trusted close and Escape dismiss without the guard or consuming page Escape', () => {
  const h = harness({ visibility: false });
  h.controller.show(model);
  const close = h.shadow.querySelector(`button[aria-label="${t('dismiss')}"]`);
  click(close, false);
  key(h.prior, 'Escape', { isTrusted: false });
  assert.deepEqual(h.sent, []);
  assert.equal(key(h.prior, 'Escape').defaultPrevented, undefined);
  assert.deepEqual(h.sent, [action('dismiss')]);
  const c = harness({ visibility: false });
  c.controller.show(model);
  click(c.shadow.querySelector(`button[aria-label="${t('dismiss')}"]`));
  assert.deepEqual(c.sent, [action('dismiss')]);
});

test('persistent dismissal uses the shared visibility, frame and geometry checks', () => {
  const h = harness();
  h.controller.show(model);
  const never = h.button('autofillOfferNever');
  h.elapsed(499);
  click(never);
  assert.deepEqual(h.sent, []);
  h.elapsed(1);
  h.setHidden(true);
  click(never);
  h.setHidden(false);
  h.elapsed(500);
  h.elapsed(101, { runFrames: false });
  click(never);
  assert.deepEqual(h.sent, []);
  h.elapsed(500);
  h.host.getBoundingClientRect = () => ({ x: 70, y: 40, width: 100, height: 32 });
  click(never);
  assert.deepEqual(h.sent, []);
  h.elapsed(500);
  click(never);
  assert.deepEqual(h.sent, [action('never')]);
});

test('unsupported, obscured and expired offers cannot activate', () => {
  for (const options of [{ supported: false }, { tracksVisibility: false }]) {
    const h = harness(options);
    assert.equal(h.controller.show(model), false);
    assert.equal(h.host?.isConnected ?? false, false);
  }
  const covered = harness({ visibility: false });
  covered.controller.show(model);
  covered.elapsed(1500);
  assert.deepEqual(covered.sent, [action('unavailable')]);
  assert.equal(covered.host.isConnected, false);
  const expired = harness();
  expired.controller.show(model);
  expired.elapsed(model.deadlineMs, { runTimers: false });
  click(expired.button('autofillOfferSignIn'));
  assert.deepEqual(expired.sent, [action('unavailable')]);
  assert.equal(expired.host.isConnected, false);
});

test('a failed exception write leaves a localized status and only Close', async () => {
  let complete;
  const h = harness({ send: () => new Promise((resolve) => { complete = resolve; }) });
  h.controller.show(model);
  h.elapsed(500);
  click(h.button('autofillOfferNever'));
  assert.equal(h.button('autofillOfferSignIn').disabled, true);
  click(h.button('autofillOfferSignIn'));
  complete({ type: 'autofillOfferNeverFailed', details: 'private storage error' });
  await new Promise(setImmediate);
  assert.deepEqual(h.sent, [action('never')]);
  assert.equal(h.shadow.querySelector('[role="status"]').textContent, t('autofillOfferNeverFailed'));
  assert.equal(h.shadow.querySelectorAll('button').length, 1);
  assert.ok(!h.shadow.textContent.includes('private storage error'));
});
