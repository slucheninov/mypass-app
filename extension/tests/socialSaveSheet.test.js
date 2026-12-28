const assert = require('node:assert/strict');
const { test } = require('node:test');
const { t } = require('../shared/i18n.js');
const { harness: sheetHarness, click, key } = require('./pageSheetHarness.js');
const { mountPageSheet } = require('../shared/page-sheet.js');

const model = {
  cardId: 'social-card', pageUrl: 'https://shop.example/login', origin: 'https://shop.example',
  host: 'shop.example', provider: 'github', deadlineMs: 60_000
};
const visible = { type: 'socialSaveCardVisible', cardId: model.cardId };
const action = (action) => ({ type: 'socialSaveCardAction', cardId: model.cardId, action });
const flush = () => new Promise(setImmediate);

function harness(options = {}) {
  let refreshes = 0;
  const h = sheetHarness((env) => {
    const createElement = env.document.createElement;
    env.document.createElement = (tag) => Object.assign(createElement(tag), { dataset: {} });
    return require('../shared/social-save-sheet.js').createController({
      ...env, onObservationChanged() { refreshes++; }
    });
  }, options);
  return Object.assign(h, { refreshes: () => refreshes });
}

test('the shared first-visible hook fires once in a live, visible document', () => {
  let receipts = 0;
  let shell;
  const h = sheetHarness((env) => {
    shell = mountPageSheet({
      ...env, deadlineMs: 60_000, trackPanelOcclusion: true, onFirstVisible: () => { receipts++; }
    });
    return shell;
  });
  assert.equal(shell.start(), true);
  h.setHidden(true);
  h.elapsed(0);
  assert.equal(receipts, 0);
  h.setHidden(false);
  h.visibility(shell.dialog, true);
  h.visibility(shell.dialog, false);
  h.visibility(shell.dialog, true);
  assert.equal(receipts, 1);
});

test('social save waits for the shared visibility guard and a first-visible receipt', async () => {
  const h = harness();
  assert.equal(h.controller.show(model), true);
  assert.equal(h.document.activeElement, h.prior);
  assert.equal(h.host.shadowRoot, null);
  assert.equal(h.shadow.querySelector('header .mypass-brand').textContent, t('extName'));
  const title = h.shadow.querySelector('h2');
  const label = t('socialSaveCardTitle', ['GitHub', 'shop.example']);
  assert.equal(title.getAttribute('aria-label'), label);
  assert.equal(title.querySelector('bdi').getAttribute('data-label'), label);
  assert.ok(!h.shadow.textContent.includes('shop.example'));
  assert.equal(h.shadow.querySelector('.social-sign-in-mark').dataset.provider, 'github');
  assert.deepEqual(h.sent, []);
  h.elapsed(499);
  click(h.button('save'));
  assert.deepEqual(h.sent, [visible]);
  await Promise.resolve();
  click(h.button('save'));
  assert.deepEqual(h.sent, [visible]);
  h.elapsed(1);
  click(h.button('save'), false);
  assert.deepEqual(h.sent, [visible]);
  const save = h.button('save');
  // The fake DOM keeps focus on a removed node. Model the browser's focus fixup.
  const actions = save.parentNode;
  const remove = actions.remove.bind(actions);
  actions.remove = () => {
    if (actions.contains(h.shadow.activeElement)) h.document.body.focus();
    remove();
  };
  save.focus();
  click(save);
  assert.deepEqual(h.sent, [visible, action('save')]);
  assert.equal(h.shadow.querySelectorAll('button').length, 0);
  await flush();
  assert.equal(h.shadow.querySelector('[role="status"]').textContent, t('socialSaveCardSaved'));
  assert.equal(h.refreshes(), 1);
  h.elapsed(999);
  assert.equal(h.host.isConnected, true);
  h.elapsed(1);
  assert.equal(h.host.isConnected, false);
  assert.equal(h.document.activeElement, h.prior);
});

test('the 1.5 s unseen timeout sends one unavailable and the 60 s lifetime closes once', () => {
  const obscured = harness({ visibility: false });
  assert.equal(obscured.controller.show(model), true);
  obscured.elapsed(1_499);
  assert.deepEqual(obscured.sent, []);
  obscured.elapsed(1);
  assert.deepEqual(obscured.sent, [action('unavailable')]);
  assert.equal(obscured.host.isConnected, false);

  const shown = harness();
  assert.equal(shown.controller.show(model), true);
  shown.elapsed(0);
  shown.elapsed(60_000, { runFrames: false });
  assert.equal(shown.host.isConnected, false);
  assert.deepEqual(shown.sent, [visible, action('close')]);
});

test('Never waits for its own geometry guard and accepts a 1 CSS px change', async () => {
  const h = harness();
  h.controller.show(model);
  const never = h.button('neverForThisSite');
  h.elapsed(499);
  await Promise.resolve();
  click(never);
  assert.deepEqual(h.sent, [visible]);
  never.getBoundingClientRect = () => ({ x: 21, y: 40, width: 100, height: 32 });
  h.elapsed(1);
  click(never);
  await flush();
  assert.deepEqual(h.sent, [visible, action('never')]);
  assert.equal(h.refreshes(), 1);
  assert.equal(h.host.isConnected, false);
});

test('a sampling gap over 100 ms restarts Never and a pending receipt blocks it', async () => {
  let receipt;
  const h = harness({ send: (msg) => msg.type === visible.type
    ? new Promise((resolve) => { receipt = resolve; })
    : Promise.resolve({ type: 'ok' }) });
  h.controller.show(model);
  const never = h.button('neverForThisSite');
  h.elapsed(500);
  click(never);
  assert.deepEqual(h.sent, [visible]);
  receipt({ type: 'ok' });
  await Promise.resolve();
  h.elapsed(101, { runFrames: false });
  click(never);
  assert.deepEqual(h.sent, [visible]);
  h.elapsed(500);
  click(never);
  assert.deepEqual(h.sent, [visible, action('never')]);
});

test('unsupported visibility rejects mounting and a refused receipt retires the card', async () => {
  for (const options of [{ supported: false }, { tracksVisibility: false }]) {
    const h = harness(options);
    assert.equal(h.controller.show(model), false);
    assert.deepEqual(h.sent, []);
  }
  const h = harness({ send: () => Promise.resolve({ type: 'socialSaveCardUnavailable' }) });
  h.controller.show(model);
  h.elapsed(0);
  await flush();
  assert.equal(h.host.isConnected, false);
  assert.equal(h.refreshes(), 0);
  assert.deepEqual(h.sent, [visible]);
});

test('a refused Save closes without a confirmation or ring refresh', async () => {
  const h = harness({ send: (msg) => Promise.resolve({ type: msg.action ? 'socialSaveCardUnavailable' : 'ok' }) });
  h.controller.show(model);
  h.elapsed(500);
  await Promise.resolve();
  click(h.button('save'));
  await flush();
  assert.deepEqual(h.sent, [visible, action('save')]);
  assert.equal(h.host.isConnected, false);
  assert.equal(h.refreshes(), 0);
});

for (const [label, act, expected, refreshes] of [
  ['Not now', (h) => click(h.button('socialSignInNotNow')), 'notNow', 1],
  ['Close', (h) => click(h.shadow.querySelector(`[aria-label="${t('dismiss')}"]`)), 'close', 0],
  ['Escape', (h) => key(h.prior, 'Escape'), 'close', 0]
]) {
  test(`${label} is available before the guard opens`, async () => {
    const h = harness({ visibility: false });
    h.controller.show(model);
    act(h);
    await flush();
    assert.deepEqual(h.sent, [action(expected)]);
    assert.equal(h.refreshes(), refreshes);
    assert.equal(h.host.isConnected, false);
  });
}

for (const lockedVia of ['save reply', 'dismissal']) {
  test(`locked ${lockedVia} announces and closes without refreshing`, async () => {
    const h = harness({ send: (msg) => Promise.resolve({ type: msg.action === 'save' ? 'locked' : 'ok' }) });
    h.controller.show(model);
    h.elapsed(500);
    await Promise.resolve();
    if (lockedVia === 'save reply') click(h.button('save'));
    else h.controller.dismiss({ cardId: model.cardId, reason: 'locked' });
    await flush();
    assert.equal(h.shadow.querySelector('[role="status"]').textContent, t('myPassLocked'));
    assert.equal(h.refreshes(), 0);
    h.elapsed(1_000);
    assert.equal(h.host.isConnected, false);
    assert.deepEqual(h.sent, lockedVia === 'save reply' ? [visible, action('save')] : [visible]);
  });
}

test('the deadline wins over confirmation and late actions cannot affect a replacement', async () => {
  let finishSave;
  const h = harness({ send: (msg) => msg.action === 'save'
    ? new Promise((resolve) => { finishSave = resolve; }) : Promise.resolve({ type: 'ok' }) });
  h.controller.show(model);
  h.elapsed(59_800);
  await Promise.resolve();
  click(h.button('save'));
  finishSave({ type: 'ok' });
  await flush();
  h.elapsed(200);
  assert.equal(h.host.isConnected, false);
  assert.equal(h.refreshes(), 1);

  h.controller.show({ ...model, cardId: 'second', deadlineMs: 120_000 });
  h.elapsed(500);
  await Promise.resolve();
  click(h.button('save'));
  assert.deepEqual(h.sent.at(-1), { ...action('save'), cardId: 'second' });
  h.controller.show({ ...model, cardId: 'third', deadlineMs: 120_000 });
  finishSave({ type: 'ok' });
  await flush();
  assert.equal(h.refreshes(), 1);
  assert.equal(h.host.isConnected, true);
  assert.equal(h.shadow.querySelector('[role="status"]').textContent, '');
});
