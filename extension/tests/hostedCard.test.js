const assert = require('node:assert/strict');
const { test } = require('node:test');
const worker = require('../hosted-card-worker.js');
const frame = require('../hosted-card-frame.js');
const cardForm = require('../shared/card-form.js');

const shop = 'https://checkout.test';
const processor = 'https://processor.test';
const other = 'https://other.test';
const card = { number: '4111111111111111', holder: 'Example', expiry: '01/35', expiryMonth: 1, expiryYear: 2035, cvv: '123' };
const id = 'card-v1:instance:incarnation:entry';
const unavailable = { type: 'error', code: 'card_unavailable' };

function documentAt(frameId, url, parentFrameId = -1) {
  return { frameId, url, parentFrameId, documentId: 'doc-' + frameId, documentLifecycle: 'active',
    parentDocumentId: parentFrameId >= 0 ? 'doc-' + parentFrameId : undefined,
    frameType: frameId === 0 ? 'outermost_frame' : 'sub_frame' };
}

function lab() {
  const tab = { id: 8, windowId: 2, url: shop };
  const state = {
    tab, docs: [documentAt(0, shop), documentAt(1, processor, 0)],
    kinds: { 1: ['number', 'holder', 'expiry', 'cvc'] }, messages: [], calls: [],
    paused: null, generation: 1, on: true, time: 0, monotonic: 0, ready: true, authorized: true,
    list: { type: 'cardList', cards: [{ id, last4: '1111' }] },
  };
  let serial = 0;
  const controller = worker.create({
    activeTab: async () => state.tab,
    framesFor: async () => state.docs,
    send: async (tabId, message, target) => {
      state.messages.push({ tabId, message, target });
      if (message.type === 'hostedCardProbe') return { kinds: state.kinds[target.frameId] };
      if (message.type === 'hostedCardCheck') return { ready: state.ready };
      if (message.type === 'hostedCardWrite') return { written: 1 };
      return {};
    },
    enabled: async () => state.on,
    revision: () => state.generation,
    list: async url => { state.calls.push(['list', url]); return state.list; },
    resolve: async (entry, url) => { state.calls.push(['fill', entry, url]); await state.paused; return { type: 'card', card }; },
    stillAuthorized: async (entry, url) => { state.calls.push(['status', entry, url]); return state.authorized; },
    makeId: () => String(++serial),
    now: () => state.time,
    elapsed: () => state.monotonic,
  });
  const start = () => controller.prepare('popup');
  const choose = (approval, args = {}, popup = 'popup') => controller.fill(popup, {
    token: approval.token, groupId: approval.groups[0].id, id, ...args,
  });
  const writes = () => state.messages.filter(({ message }) => message.type === 'hostedCardWrite');
  return { state, controller, start, choose, writes, tab };
}

test('discovery probes have the same shape when locked, unpaired, disabled or empty', async () => {
  const variants = [
    { type: 'locked' }, { type: 'pairingRequired' }, { type: 'cardList', cards: [] }, null,
  ];
  const successful = lab();
  const approval = await successful.start();
  assert.equal(approval.topHost, 'checkout.test');
  assert.equal(approval.groups[0].recipient, 'processor.test');
  assert.equal(approval.groups[0].frames, 1);
  for (const list of variants) {
    const run = lab();
    if (list) run.state.list = list;
    else run.state.on = false;
    await run.start();
    assert.deepEqual(run.state.messages, successful.state.messages);
    assert.deepEqual(run.writes(), []);
  }
});

test('a session is popup-bound and its one card choice can only be used once', async () => {
  const run = lab();
  const approval = await run.start();
  assert.deepEqual(await run.choose(approval, {}, 'other-popup'), unavailable);
  assert.deepEqual(await run.choose(approval, { token: 'different' }), unavailable);
  assert.deepEqual(await run.choose(approval, { groupId: 'different' }), unavailable);
  assert.deepEqual(await run.choose(approval, { id: 'card-v1:different' }), unavailable);
  const responses = await Promise.all([run.choose(approval), run.choose(approval)]);
  assert.deepEqual(responses, [{ type: 'hostedCardFilled' }, unavailable]);
  assert.deepEqual(run.state.calls, [['list', shop], ['fill', id, shop], ['status', id, shop]]);
  assert.deepEqual(run.writes().map(({ tabId, target, message }) => [tabId, target, message.origin]), [
    [8, { frameId: 1, documentId: 'doc-1' }, processor],
  ]);
});

test('closing the popup retires the approval without sending anything to a frame', async () => {
  const run = lab();
  const approval = await run.start();
  run.controller.disconnect('popup');
  assert.deepEqual(await run.choose(approval), unavailable);
  assert.deepEqual(run.state.messages.map(({ message }) => message.type), ['hostedCardProbe']);
});

for (const [label, change] of [
  ['different tab', (state, tab) => { state.tab = { ...tab, id: 9 }; }],
  ['different window', (state, tab) => { state.tab = { ...tab, windowId: 7 }; }],
  ['inactive tab', state => { state.tab = null; }],
  ['swapped top document', state => { state.docs[0].documentId = 'new-top'; }],
  ['swapped frame document', state => { state.docs[1].documentId = 'new-frame'; }],
  ['origin change', state => { state.docs[1].url = other; }],
  ['inactive document', state => { state.docs[1].documentLifecycle = 'cached'; }],
  ['expired approval by wall clock', state => { state.time += 60_000; }],
  ['expired approval by monotonic clock', state => { state.monotonic += 60_000; }],
  ['showCards turned off', state => { state.on = false; }],
  ['authorization replaced', state => { state.generation++; }],
]) test(`an approval refuses a ${label}`, async () => {
  const run = lab();
  const approval = await run.start();
  change(run.state, run.tab);
  assert.deepEqual(await run.choose(approval), unavailable);
  assert.deepEqual(run.writes(), []);
  assert.equal(run.state.calls.length, 1);
});

for (const [label, change] of [
  ['observed lock or pairing change', ({ state, controller }) => { state.generation++; controller.revoke(); }],
  ['lock or changed incarnation in the fresh bridge check', ({ state }) => { state.authorized = false; }],
  ['a replacement top document after card resolution began', ({ state }) => { state.docs[0].documentId = 'new'; }],
  ['a replacement frame after card resolution began', ({ state }) => { state.docs[1].documentId = 'new'; }],
  ['showCards switched off during resolution', ({ state }) => { state.on = false; }],
  ['a frame hidden while the card was being resolved', ({ state }) => { state.ready = false; }],
  ['a native reply over the three-second deadline', ({ state }) => { state.monotonic += 3000; }],
]) test(`rechecks refuse ${label}`, async () => {
  const run = lab();
  const approval = await run.start();
  let release;
  run.state.paused = new Promise(resolve => { release = resolve; });
  const result = run.choose(approval);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.state.calls.at(-1)[0], 'fill');
  change(run);
  release();
  assert.deepEqual(await result, unavailable);
  assert.deepEqual(run.writes(), []);
  if (run.state.generation !== 1) {
    assert.equal(run.state.messages.at(-1).message.type, 'hostedCardCancel');
    assert.equal(run.state.messages.at(-1).target.documentId, 'doc-1');
  }
  assert.deepEqual(await run.choose(approval), unavailable);
});

for (const url of ['http://parent.test', 'about:blank', 'about:srcdoc', 'blob:https://parent.test/xyz', 'data:text/html,test']) {
  test(`an HTTPS descendant of ${url} cannot be probed`, async () => {
    const run = lab();
    run.state.docs = [documentAt(0, shop), documentAt(2, url, 0), documentAt(1, processor, 2)];
    assert.deepEqual(await run.start(), unavailable);
    assert.deepEqual(run.state.messages, []);
  });
}

test('an HTTP top document and an HTTPS URL with a mismatched parent document are refused', async () => {
  const run = lab();
  run.state.docs[0].url = 'http://checkout.test';
  assert.deepEqual(await run.start(), unavailable);
  run.state.docs[0].url = shop;
  run.state.docs[1].parentDocumentId = 'wrong-top';
  assert.deepEqual(await run.start(), unavailable);
  assert.deepEqual(run.state.messages, []);
});

test('a split choice uses the exact origin and one parent document, with values divided by role', async () => {
  const run = lab();
  run.state.docs.push(documentAt(2, processor, 0), documentAt(3, processor, 0), documentAt(4, processor + ':444', 0),
    documentAt(5, other, 0), documentAt(6, processor, 5), documentAt(7, processor, 0), documentAt(8, processor, 0));
  run.state.kinds = { 1: ['number'], 2: ['expiry'], 3: ['cvc'], 4: ['cvc'], 6: ['holder'], 7: ['expMonth'], 8: ['expYear'] };
  const approval = await run.start();
  assert.deepEqual(approval.groups.map(({ recipient, frames }) => [recipient, frames]),
    [['processor.test', 5], ['processor.test:444', 1], ['processor.test', 1]]);
  assert.deepEqual(await run.choose(approval), { type: 'hostedCardFilled' });
  assert.deepEqual(run.writes().map(({ target, message }) => [target.frameId, message.values]), [
    [1, { number: card.number }], [2, { expiry: { month: 1, year: 2035 } }], [3, { cvc: card.cvv }],
    [7, { expMonth: 1 }], [8, { expYear: 2035 }],
  ]);
});

test('a recipient nested in a third-party frame names every origin between it and the top page', async () => {
  const run = lab();
  run.state.docs.push(documentAt(5, other + ':8443/path?title=untrusted', 0), documentAt(6, processor, 5),
    documentAt(7, shop, 0), documentAt(8, processor, 7), documentAt(9, processor, 8));
  Object.assign(run.state.kinds, { 6: ['number', 'cvc'], 8: ['number', 'cvc'], 9: ['number', 'cvc'] });
  const { groups } = await run.start();
  assert.deepEqual(groups.map(({ recipient, via }) => [recipient, via]), [
    ['processor.test', []], ['processor.test', ['other.test:8443']],
    ['processor.test', ['checkout.test']], ['processor.test', ['processor.test', 'checkout.test']],
  ]);
});

test('a CVC frame receives no message carrying values for a card without a stored CVC', async () => {
  const run = lab();
  run.state.docs.push(documentAt(2, processor, 0));
  run.state.kinds = { 1: ['number'], 2: ['cvc'] };
  const old = card.cvv;
  card.cvv = '';
  try {
    assert.deepEqual(await run.choose(await run.start()), { type: 'hostedCardFilled' });
    assert.deepEqual(run.writes().map(({ target, message }) => [target.frameId, message.values]), [[1, { number: card.number }]]);
  } finally { card.cvv = old; }
});

function renderer({ winOrigin = processor, ancestor = shop } = {}) {
  const node = { isConnected: true, value: '', getBoundingClientRect: () => ({ left: 3, top: 3, right: 35, bottom: 23, width: 32, height: 20 }) };
  const view = { top: {}, origin: winOrigin, location: { ...new URL(processor), href: processor, origin: processor,
    protocol: 'https:', ancestorOrigins: [ancestor] }, document: { visibilityState: 'visible' },
    innerWidth: 200, innerHeight: 200, addEventListener(type, handler) { this[type] = handler; } };
  const selection = { fields: [{ node, kind: 'number' }] };
  const state = { visible: true, on: true, selection, time: 0, paused: null, writes: [] };
  const controller = frame.create({
    view, now: () => state.time, elapsed: () => state.time, enabled: () => state.on,
    setValue(box, value) { state.writes.push(value); box.value = value; },
    cardForm: { hostedSelection: () => state.selection, sameHostedSelection: (a, b) => a === b,
      hostedWrites: () => [{ box: node, value: values => values.number }] },
    sample: async () => { await state.paused; return state.visible; },
  });
  const message = { ticket: 'ticket', origin: processor, ancestors: [shop], end: { wall: 3000, monotonic: 3000 } };
  const probe = () => controller.handle({ ...message, type: 'hostedCardProbe' });
  const write = () => controller.handle({ ...message, type: 'hostedCardWrite', values: { number: card.number } });
  return { view, state, controller, message, probe, write };
}

test('an opaque document, opaque ancestor, hidden tab, or zero-size frame has no eligible fields', async () => {
  for (const run of [renderer({ winOrigin: 'null' }), renderer({ ancestor: 'null' })]) {
    assert.deepEqual(await run.probe(), {});
  }
  const run = renderer();
  run.view.document.visibilityState = 'hidden';
  assert.deepEqual(await run.probe(), {});
  run.view.document.visibilityState = 'visible';
  run.view.innerWidth = 0;
  assert.deepEqual(await run.probe(), {});
  run.view.innerWidth = 200;
  run.state.visible = false;
  assert.deepEqual(await run.probe(), {});
  assert.deepEqual(run.state.writes, []);
});

for (const [label, change] of [
  ['hidden frame', ({ state }) => { state.visible = false; }],
  ['changed origin', ({ view }) => { view.origin = other; }],
  ['changed ancestor origin', ({ view }) => { view.location.ancestorOrigins = [other]; }],
  ['changed control', ({ state }) => { state.selection = { fields: [] }; }],
  ['disabled setting', ({ state }) => { state.on = false; }],
  ['expired reply', ({ state }) => { state.time = 3000; }],
  ['retired page', ({ view }) => { view.pagehide(); }],
  ['pending write cancelled by lock', ({ controller, message }) => controller.handle({ ...message, type: 'hostedCardCancel' })],
]) test(`the frame rechecks a ${label} immediately before writing`, async () => {
  const run = renderer();
  assert.deepEqual(await run.probe(), { kinds: ['number'] });
  let release;
  run.state.paused = new Promise(resolve => { release = resolve; });
  const write = run.write();
  await change(run);
  release();
  await write;
  assert.deepEqual(run.state.writes, []);
});

test('a consumed frame write ticket cannot be replayed', async () => {
  const run = renderer();
  assert.deepEqual(await run.write(), {});
  await run.probe();
  assert.deepEqual(await run.write(), { written: 1 });
  assert.deepEqual(await run.write(), {});
  assert.deepEqual(run.state.writes, [card.number]);
});

test('split expiry values are formatted without the other half in the frame payload', () => {
  const node = { tagName: 'INPUT', type: 'text', maxLength: 2, getAttribute: () => null };
  assert.equal(cardForm.expiryValueFor(node, 'expMonth', { expiryMonth: 1 }), '01');
  assert.equal(cardForm.expiryValueFor(node, 'expYear', { expiryYear: 2035 }), '35');
});
