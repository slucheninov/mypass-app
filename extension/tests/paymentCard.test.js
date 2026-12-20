const assert = require('node:assert/strict');
const test = require('node:test');
const card = require('../shared/payment-card.js');

test('card digits strip spaces and dashes only', () => {
  assert.equal(card.cardDigits('4242 4242-4242 4242'), '4242424242424242');
  for (const raw of ['4242a', '', ' - ', '4242\t4242', '４２４２']) {
    assert.equal(card.cardDigits(raw), null);
  }
  assert.equal(card.lastFour('4242424242421234'), '1234');
  assert.equal(card.lastFour('12'), '12');
});

test('plausible numbers need 12 to 19 digits and Luhn', () => {
  for (const digits of [
    '4242424242424242', '378282246310005', '5555555555554444', '2223003122003222',
    '000000000000', '0000000000000000000',
  ]) {
    assert.equal(card.isPlausibleCardNumber(digits), true, digits);
  }
  for (const digits of ['4242424242424241', '00000000000', '00000000000000000000']) {
    assert.equal(card.isPlausibleCardNumber(digits), false, digits);
  }
  // Rust's plausibility function takes digits already normalized by its caller.
  assert.equal(card.luhnValid('4242 4242 4242 4242'), false);
  assert.equal(card.isPlausibleCardNumber('4242 4242 4242 4242'), true);
});

test('expiry parsing matches the bridge rules', () => {
  for (const text of ['08/29', '8/29', '08/2029', '08-29', '08.29', '0829', '082029', '2029-08', ' 08 / 29 ', '2029/8']) {
    assert.deepEqual(card.parseExpiry(text), { month: 8, year: 2029 }, text);
  }
  assert.deepEqual(card.parseExpiry('12/2099'), { month: 12, year: 2099 });
  for (const text of ['13/29', '00/29', '08/9', '08/2100', 'Aug 2029', 'abc', '', '2029.08', '08\t/29', '132029', '082100', '202908', '82029']) {
    assert.equal(card.parseExpiry(text), null, text);
  }
  assert.equal(card.formatExpiry({ month: 8, year: 2029 }), '08/29');
});

test('path keys only accept HTTPS without userinfo and ignore query and fragment', () => {
  assert.equal(card.pathKey('https://SHOP.example:8443/checkout?error=1#test'), 'https://shop.example:8443/checkout');
  for (const url of ['http://shop.example/', 'https://user@shop.example/', 'https://:pass@shop.example/', '/checkout']) {
    assert.equal(card.pathKey(url), null);
  }
});

test('mayShareSite compares the last two labels', () => {
  assert.equal(card.mayShareSite('pay.shop.example', 'shop.example'), true);
  assert.equal(card.mayShareSite('shop.example.', 'SHOP.example'), true);
  assert.equal(card.mayShareSite('bank.example', 'shop.example'), false);
  assert.equal(card.mayShareSite('10.0.0.1', '10.0.0.2'), false);
  assert.equal(card.mayShareSite('10.0.0.1', 'merchant.0.1'), false);
  assert.equal(card.mayShareSite('10.0.0.1', '10.0.0.1'), true);
  assert.equal(card.mayShareSite('[2001:DB8::1]', '[2001:db8::1]'), true);
  assert.equal(card.mayShareSite('[2001:db8::1]', '[2001:db8::2]'), false);
});

test('never sites match the site and its subdomains and keep the newest 500', () => {
  assert.equal(card.isNeverSite(['shop.example'], 'shop.example'), true);
  assert.equal(card.isNeverSite(['shop.example'], 'pay.shop.example'), true);
  assert.equal(card.isNeverSite(['shop.example'], 'evilshop.example'), false);
  let sites = [];
  for (let i = 0; i <= 500; i += 1) sites = card.addNeverSite(sites, `shop${i}.example`);
  assert.equal(sites.length, 500);
  assert.equal(sites[0], 'shop1.example');
  assert.equal(sites.at(-1), 'shop500.example');
  sites = card.addNeverSite(sites, 'shop1.example');
  assert.equal(sites.length, 500);
  assert.equal(sites[0], 'shop2.example');
  assert.equal(sites.at(-1), 'shop1.example');
});

test('landing waits on the checkout path and other sites and drops after ten minutes', () => {
  const pending = { checkoutUrl: 'https://shop.example/checkout', checkoutHost: 'shop.example', capturedAt: 0 };
  for (const url of [
    'https://shop.example/checkout?e=1', 'https://shop.example/checkout#x', 'https://bank.example/3ds',
    'http://shop.example/thanks', 'https://user@shop.example/thanks',
  ]) {
    assert.equal(card.landingVerdict(pending, url, 1), 'wait', url);
  }
  for (const url of ['https://shop.example/thanks', 'https://www.shop.example/']) {
    assert.equal(card.landingVerdict(pending, url, 1), 'candidate', url);
  }
  assert.equal(card.landingVerdict(pending, 'https://shop.example/thanks', 600000), 'drop');
  assert.equal(card.landingVerdict(pending, 'https://shop.example/thanks', 600001), 'drop');
});
