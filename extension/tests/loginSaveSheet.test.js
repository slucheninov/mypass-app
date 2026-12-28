const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createController } = require('../shared/login-save-sheet.js');
const { click, harness, key } = require('./pageSheetHarness.js');

const model = {
  sheetId: 'login-1', operation: 'update', username: 'alice@example.test',
  host: 'login.example.test', deadlineMs: 60_000
};
const action = (name) => ({ type: 'loginSaveSheetAction', sheetId: model.sheetId, action: name });

test('save and update display the submitted identity inside a closed shadow root', () => {
  for (const [operation, title, label] of [
    ['save', 'Save password?', 'loginSavePassword'],
    ['update', 'Update password?', 'updatePassword'],
  ]) {
    const h = harness(createController);
    assert.ok(h.controller.show({ ...model, operation }));
    assert.equal(h.host.shadowRoot, null);
    assert.equal(h.shadow.querySelector('h2').textContent, title);
    assert.deepEqual(h.shadow.querySelectorAll('bdi').map((node) => node.getAttribute('data-label')),
      [model.host, model.username]);
    assert.ok(!h.shadow.textContent.includes(model.username), 'the username is not text searchable by the page');
    assert.ok(h.button(label));
  }
});

test('save, update and never require a trusted click and stable visibility', () => {
  for (const [operation, label, expected] of [
    ['save', 'loginSavePassword', 'save'],
    ['update', 'updatePassword', 'save'],
    ['save', 'promptNeverSaveSite', 'never'],
  ]) {
    const h = harness(createController);
    h.controller.show({ ...model, operation });
    h.elapsed(499);
    click(h.button(label));
    assert.deepEqual(h.sent, []);
    h.elapsed(1);
    click(h.button(label), false);
    assert.deepEqual(h.sent, []);
    click(h.button(label));
    assert.deepEqual(h.sent, [action(expected)]);
    assert.equal(h.controller.isOpen(), false);
  }
});

test('dismiss buttons and Escape work immediately even without observed visibility', () => {
  for (const activate of [
    (h) => click(h.button('notNow')),
    (h) => click(h.button('Close', true)),
    (h) => key(h.document.documentElement, 'Escape'),
  ]) {
    const h = harness(createController, { visibility: false });
    h.controller.show(model);
    activate(h);
    assert.deepEqual(h.sent, [action('dismiss')]);
    assert.equal(h.host.isConnected, false);
  }
});

test('unavailable, retired and expired cards leave the toolbar fallback intact', () => {
  const hidden = harness(createController, { visibility: false });
  hidden.controller.show(model);
  hidden.elapsed(1500);
  assert.equal(hidden.controller.isOpen(), false);
  assert.deepEqual(hidden.sent, []);

  const expired = harness(createController);
  expired.controller.show(model);
  expired.elapsed(60_000, { runFrames: false });
  assert.equal(expired.controller.isOpen(), false);
  assert.deepEqual(expired.sent, []);

  const retired = harness(createController);
  retired.controller.show(model);
  retired.controller.close('another-id');
  assert.equal(retired.controller.isOpen(), true);
  retired.controller.close(model.sheetId);
  assert.equal(retired.controller.isOpen(), false);
  assert.deepEqual(retired.sent, []);
});
