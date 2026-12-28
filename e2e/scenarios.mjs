import assert from 'node:assert/strict';
import { createHash, createHmac, createPublicKey, verify } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { closedButtons, inlineIcon, PASSWORD, shadowClick, until } from './browser.mjs';

const menu = 'data-mypass-inline-panel';
const gap = (match, reason) => ({ match, reason });
const credentials = { user: 'alice', pass: 'alice-lab-password' };
const card = { pan: '4111111111111111', holder: 'Alice Example', expiry: '01/35', cvc: '123' };
const identity = {
  given: 'Alice', family: 'Example', full: 'Alice Example', org: 'Example Company',
  line1: '12 Example Lane', line2: 'Unit 3', city: 'Example City', region: 'CA',
  zip: '90210', country: 'US', phone: '+12025550123', email: 'alice@example.test',
  birthday: '1990-03-14',
};
const counter = Buffer.alloc(8);
counter.writeBigUInt64BE(1_700_000_000n / 30n);
const digest = createHmac('sha1', '12345678901234567890').update(counter).digest();
const otp = String((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fff_ffff) % 1_000_000).padStart(6, '0');

export class Observation extends Error {}

async function values(scope, expected) {
  function collect() {
    return Promise.all(Object.keys(expected).map(async id => [id, await scope.locator('#' + id).inputValue()]))
      .then(entries => Object.fromEntries(entries));
  }
  let actual;
  try {
    await until(`filled fields ${Object.keys(expected).join(', ')}`, async () => {
      actual = await collect();
      return Object.entries(expected).every(([key, value]) => actual[key] === value);
    }, 1400);
  } catch (error) {
    if (!actual) throw error;
    const differences = Object.keys(expected).filter(key => actual[key] !== expected[key]);
    throw new Observation(differences.map(key => `${key}=${JSON.stringify(actual[key])}, expected ${JSON.stringify(expected[key])}`).join('; '));
  }
  return `Verified ${Object.keys(expected).join(', ')}`;
}

export function scenarios(browser, bridge, artifact) {
  const { page } = browser;
  const cases = [];
  const test = (id, name, verify, expectedFailure) => cases.push({ id, name, verify, expectedFailure });
  const skip = (id, name, reason) => cases.push({ id, name, reason });
  async function go(path, host = 'shop.example.test', http = false) {
    await browser.closePopup();
    await page.goto(`${http ? 'http' : 'https'}://${host}:${http ? 8080 : 8443}${path}`, { waitUntil: 'load' });
    await page.bringToFront();
  }

  async function openInline(id, scope = page) {
    const field = scope.locator('#' + id);
    await field.scrollIntoViewIfNeeded();
    await field.focus();
    let icon;
    try {
      icon = await until(`inline icon for #${id}`, () => inlineIcon(scope, field), 2200);
    } catch (error) {
      if (!error.message.startsWith('Timed out waiting for inline icon')) throw error;
      throw new Observation(`No inline icon appeared at #${id}`);
    }
    await page.mouse.click(icon.x, icon.y);
  }

  async function inline(id, row = /Lab alice/, scope = page) {
    await openInline(id, scope);
    await shadowClick(browser, menu, row);
  }

  async function fillPopup(row = 'Lab alice', options) {
    await until('content scripts loaded on the target page', async () =>
      await page.locator('[data-mypass-inline-icon]').count() > 0);
    const readFields = () => page.locator('input').evaluateAll(nodes => nodes.map(node => node.value));
    const relevant = await readFields();
    for (let attempt = 1; attempt <= 4; attempt++) {
      const popup = await browser.popup(options);
      const cursor = bridge.events.length;
      await popup.click('#list li .credential-title', row);
      const applied = await until('the real popup selection to change a form control', async () => {
        const notified = bridge.events.slice(cursor).some(event => event.event === 'credentialFilled');
        if (!notified) return false;
        const actual = await readFields();
        return actual.some((value, i) => value !== relevant[i]);
      }, 1100).catch(error => {
        if (!error.message.startsWith('Timed out waiting for')) throw error;
        return false;
      });
      if (applied) {
        if (attempt > 1) browser.warnings.push(`Lab repeated the real toolbar gesture ${attempt - 1} time(s) before a field changed.`);
        await until('the filled popup to close', async () => !await browser.popupTarget());
        return;
      }
      await browser.closePopup();
    }
    throw new Error('Four real toolbar selections did not change any expected form control');
  }

  async function capturePopup(id, popup) {
    await popup.screenshot(artifact(`${id}-popup.png`));
  }

  test('login-plain-inline', 'Plain login via inline menu', async () => {
    await go('/plain');
    await openInline('pass');
    await until('the credential row', async () =>
      (await closedButtons(browser.pageCdp, menu)).some(button => button.text.includes('Lab alice')));
    await page.screenshot({path: artifact('login-inline-menu.png')});
    await shadowClick(browser, menu, /Lab alice/);
    return values(page, credentials);
  });
  test('login-inline-full-form', 'One inline choice fills both login fields', async () => {
    await go('/tokens');
    await inline('pass');
    return values(page, credentials);
  });
  test('login-popup', 'Visible toolbar popup fills login', async () => {
    await go('/tokens');
    const popup = await browser.popup();
    await popup.locate('#list li', 'Lab alice');
    await capturePopup('login', popup);
    await fillPopup();
    return values(page, credentials);
  });
  test('login-shortcut', 'Browser keyboard shortcut opens popup and fills', async () => {
    // Use a GET form so the page's proactive sign-in sheet does not compete with the toolbar.
    await go('/tokens-get');
    await fillPopup('Lab alice', { viaKeyboard: true });
    return values(page, credentials);
  });
  skip('login-context-menu', 'Context-menu fill', 'The manifest has no contextMenus permission and the extension has no contextMenus registration.');
  test('login-subdomain', 'PSL match on a different subdomain', async () => {
    await go('/tokens', 'auth.example.test');
    await inline('pass');
    await values(page, credentials);
    return 'A Login stored for example.test filled the password on auth.example.test';
  });
  test('login-http-refused', 'HTTP page refused', async () => {
    await go('/tokens', 'shop.example.test', true);
    const popup = await browser.popup();
    await popup.locate('#empty-panel');
    assert.equal(await popup.evaluate('document.querySelector("#list").childElementCount'), 0);
    await browser.closePopup();
    await openInline('pass');
    await until('the loaded HTTP inline panel', async () => (await closedButtons(browser.pageCdp, menu)).length);
    assert.equal((await closedButtons(browser.pageCdp, menu)).some(button => button.text.includes('Lab alice')), false);
    await values(page, { user: '', pass: '' });
    return 'Inline icon rendered. The popup and inline menu offered no matching Login and fields stayed empty';
  });
  test('login-lookalike-refused', 'Unrelated and lookalike domains refused', async () => {
    for (const host of ['unrelated.test', 'shop.example.test.lookalike.test']) {
      await go('/tokens', host);
      await openInline('pass');
      await until('the loaded inline panel', async () => (await closedButtons(browser.pageCdp, menu)).length);
      assert.equal((await closedButtons(browser.pageCdp, menu)).some(button => button.text.includes('Lab alice')), false);
      await values(page, {user: '', pass: ''});
    }
    return 'Both HTTPS hosts offered no saved login and both fields stayed empty';
  });
  test('login-token', 'Autocomplete username/current-password tokens', async () => {
    await go('/tokens');
    await inline('user');
    return values(page, credentials);
  });
  test('login-steps-inline', 'Username-first on the same document', async () => {
    await go('/steps-inline');
    await inline('user');
    await values(page, { user: credentials.user });
    await page.locator('#next').click();
    await inline('pass');
    return values(page, credentials);
  });
  test('login-steps-pages', 'Username-first across documents', async () => {
    await go('/steps-user');
    await inline('user');
    await values(page, { user: credentials.user });
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.waitForURL('**/steps-password');
    await inline('pass');
    return values(page, { pass: credentials.pass });
  });
  test('login-continuation-order', 'Selected account is first on the same-site password step', async () => {
    await go('/steps-user', 'shop.multi.test');
    await inline('user', /Lab bob/);
    await values(page, { user: 'bob' });
    await go('/steps-password', 'auth.multi.test');
    await openInline('pass');
    const rows = await until('two candidate rows', async () => {
      const buttons = (await closedButtons(browser.pageCdp, menu)).filter(button => button.text.includes('Lab '));
      return buttons.length === 2 ? buttons : false;
    });
    assert.match(rows[0].text, /Lab bob/);
    await values(page, { pass: '' });
    await shadowClick(browser, menu, /Lab bob/);
    return values(page, { pass: 'bob-lab-password' });
  });
  test('login-continuation-wrong-host', 'Another matching site keeps its normal account order', async () => {
    await go('/steps-user', 'multi.test');
    await inline('user', /Lab bob/);
    await values(page, { user: 'bob' });
    await go('/steps-password', 'other-login.test');
    await openInline('pass');
    const rows = await until('two candidate rows', async () => {
      const buttons = (await closedButtons(browser.pageCdp, menu)).filter(button => button.text.includes('Lab '));
      return buttons.length === 2 ? buttons : false;
    });
    assert.match(rows[0].text, /Lab alice/);
    return values(page, { pass: '' });
  });
  test('login-edited-fields', 'Preserve an edited companion and isolate two native forms', async () => {
    await go('/two-login-forms');
    await page.locator('#user').fill('typed-account');
    await inline('pass');
    await values(page, { user: 'typed-account', pass: credentials.pass, 'other-user': '', 'other-pass': '' });
    await page.locator('#other-pass').fill('typed-password');
    await inline('other-user');
    await values(page, { user: 'typed-account', pass: credentials.pass, 'other-user': 'alice', 'other-pass': 'typed-password' });
    await inline('other-pass');
    return values(page, { user: 'typed-account', pass: credentials.pass, 'other-user': 'alice', 'other-pass': credentials.pass });
  });
  test('login-revalidate-companion', 'An input event can invalidate the companion before its write', async () => {
    await go('/replace-login-companion');
    await inline('user');
    return values(page, { user: 'alice', pass: '' });
  });
  test('login-late', 'SPA inserts its form after load', async () => {
    await go('/late');
    await page.locator('#insert').click();
    await inline('user');
    await inline('pass');
    return values(page, credentials);
  });
  test('login-controlled', 'Controlled inputs survive re-render', async () => {
    await go('/controlled');
    await fillPopup();
    await values(page, credentials);
    await page.locator('#render').click();
    await values(page, credentials);
    assert.deepEqual((await page.evaluate(() => window.events)).sort(),
      ['pass:change', 'pass:input', 'user:change', 'user:input']);
    return 'Both values survived re-render and both controls received input and change';
  });
  test('login-loose', 'Login controls outside a form', async () => {
    await go('/loose');
    await inline('user');
    return values(page, credentials);
  });
  test('login-shadow', 'Login in open shadow DOM', async () => {
    await go('/shadow');
    await inline('pass');
    await values(page, credentials);
    await page.locator('#insert-shadow').click();
    await inline('late-pass');
    return values(page, { 'late-user': 'alice', 'late-pass': credentials.pass });
  });
  test('login-frame', 'Login in a same-origin iframe', async () => {
    await go('/frame');
    const frame = page.frameLocator('iframe');
    await inline('user', /Lab alice/, frame);
    await inline('pass', /Lab alice/, frame);
    return values(frame, credentials);
  });
  test('login-multiple', 'Choose the second of two matching logins', async () => {
    await go('/tokens', 'multi.test');
    await openInline('pass');
    await until('both matching logins', async () => {
      const buttons = await closedButtons(browser.pageCdp, menu);
      return ['alice', 'bob'].every(name => buttons.some(button => button.text.includes('Lab ' + name)));
    });
    await shadowClick(browser, menu, /Lab bob/);
    return values(page, { user: 'bob', pass: 'bob-lab-password' });
  });
  test('login-change', 'Current password fill preserves new and confirm', async () => {
    await go('/change', 'change.test');
    await inline('pass');
    return values(page, { ...credentials, new: '', confirm: '' });
  });
  test('login-generated', 'Registration fills generated and confirmation passwords', async () => {
    await go('/signup', 'register.test');
    await inline('new', /Generate password/i);
    const password = await until('the generated password', () => page.locator('#new').inputValue());
    assert.ok(password.length >= 12);
    await values(page, { new: password, confirm: password, user: '' });
    return `Generated ${password.length} characters and filled both password controls`;
  });

  let lastLoginSubmit = 0;
  async function submitLogin(host, password, expectedPrompt = true, path = '/save-inline', username = 'alice') {
    await go(path, host);
    await page.locator('#pass').focus();
    await until('the extension initialized on the password control', () => inlineIcon(page, page.locator('#pass')));
    await page.locator('#user').fill(username);
    if (path === '/change-inline') {
      await page.locator('#new').fill(password);
      await page.locator('#confirm').fill(password);
    }
    await page.locator('#pass').fill(path === '/change-inline' ? credentials.pass : password);
    // Independent cases share a tab. Exercise each outside the compare throttle, except the
    // repeated-submission tests which explicitly issue multiple attempts from one gesture.
    await sleep(Math.max(0, 2550 - (Date.now() - lastLoginSubmit)));
    lastLoginSubmit = Date.now();
    const previous = await browser.worker.evaluate(async () => {
      const records = (await chrome.storage.session.get('pendingPrompts')).pendingPrompts || [];
      return records.filter(record => record.kind === 'saveLogin').map(record => record.id);
    });
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('#submitted').waitFor();
    let pending;
    try {
      pending = await until('a save record for this form', () =>
        browser.worker.evaluate(async ids => {
          const records = (await chrome.storage.session.get('pendingPrompts')).pendingPrompts || [];
          const record = records.find(record => record.kind === 'saveLogin' && !ids.includes(record.id));
          return record?.id;
        }, previous), expectedPrompt ? 3500 : 1600);
    } catch (error) {
      if (!error.message.startsWith('Timed out waiting for a save record')) throw error;
      throw new Observation('Submitted login completed without a visible save/update prompt');
    }
    if (!expectedPrompt) return pending;
    const window = await browser.promptTarget();
    const toolbar = await browser.popupTarget();
    if (window || toolbar) {
      const popup = await browser.popup({ open: false, prompt: !!window });
      try {
        await popup.locate('.pc-card h1');
        return popup;
      } catch (error) {
        if (!error.message.startsWith('Timed out waiting for popup control')) throw error;
      }
    }

    // The automatic action popup may lose its active target on the Xvfb desktop. Open the
    // extension's real fallback window for the record already made by the trusted submit.
    await browser.closePopup();
    await browser.worker.evaluate(id => chrome.windows.create({
      url: chrome.runtime.getURL('prompt.html?prompt=' + encodeURIComponent(id)),
      type: 'popup', focused: true, width: 420, height: 500,
    }), pending);
    browser.warnings.push('Lab opened the real prompt-window fallback for the submitted login.');
    const popup = await browser.popup({ open: false, prompt: true });
    await popup.locate('.pc-card h1');
    return popup;
  }

  test('login-save', 'Save new login prompt reaches AppCore proposal UI', async () => {
    const popup = await submitLogin('save.test', 'new-fixture-password');
    await capturePopup('save-login', popup);
    const cursor = bridge.events.length;
    await popup.click('.pc-card button', 'Save');
    await bridge.event('loginProposal', cursor);
    return 'Real Save button produced a bridge Login proposal for MyPass review';
  });
  test('login-update', 'Changed password offers updating an existing Login', async () => {
    const popup = await submitLogin('change.test', 'changed-fixture-password');
    await popup.locate('.pc-card button', 'Update');
    const cursor = bridge.events.length;
    await popup.click('.pc-card button', 'Update password');
    await bridge.event('loginProposal', cursor);
    return 'Update password reached the desktop review';
  });
  test('login-update-post', 'A same-origin form POST still offers an update after navigation', async () => {
    const popup = await submitLogin('change.test', 'posted-new-password', true, '/plain');
    await popup.locate('.pc-card button', 'Update password');
    await popup.click('.pc-card button', 'Not now');
    return 'The password update survived the same-origin landing';
  });
  test('login-update-new-password', 'Password change compares the new password', async () => {
    const popup = await submitLogin('change.test', 'different-new-password', true, '/change-inline');
    await popup.click('.pc-card button', 'Not now');
    return 'An unchanged current password and changed new password offered an update';
  });
  for (const [id, label, password, path] of [
    ['unchanged', 'Unchanged password', credentials.pass, '/save-inline'],
    ['rejected', 'Visibly rejected password', 'wrong-guess', '/rejected-login'],
    ['repeated', 'A script-driven repeated submit', 'different-guess', '/repeated-login'],
  ]) {
    test('login-update-' + id, label + ' offers no prompt', async () => {
      await assert.rejects(submitLogin('change.test', password, false, path), Observation);
      return 'No prompt was created';
    });
  }
  test('login-update-locked', 'A locked vault refuses login evaluation', async () => {
    await bridge.command('lock');
    try {
      await assert.rejects(submitLogin('change.test', 'different-password', false), Observation);
      return 'No prompt was created while locked';
    } finally { await bridge.command('unlock'); }
  });
  test('login-save-unknown-username', 'Unknown username on a matching site remains a new Login', async () => {
    const popup = await submitLogin('change.test', 'unrelated-password', true, '/save-inline', 'unknown');
    await popup.locate('.pc-card button', 'Save');
    return 'A new Login was offered';
  });
  test('login-never-save', 'Never suppresses saves and Clear exceptions restores them', async () => {
    const popup = await submitLogin('never.test', 'never-fixture-password');
    await popup.click('.pc-card button', 'Never for this site');
    await assert.rejects(submitLogin('never.test', 'another-fixture-password', false), Observation);
    await go('/tokens');
    const preferences = await browser.popup();
    await preferences.click('#more-menu-btn');
    await preferences.click('#clear-social-sign-in-never-ask');
    const restored = await submitLogin('never.test', 'after-clear-password');
    await restored.locate('.pc-card button', 'Save');
    await restored.click('.pc-card button', 'Not now');
    return 'The site exception suppressed a second prompt and the popup cleared it';
  });

  async function unlockPopup(popup) {
    await popup.type('#unlock-password', PASSWORD);
    await popup.click('#unlock-submit-btn');
    await popup.locate('#list li', 'Lab alice');
  }
  test('login-never-offer', 'Never offer sign-in on this host', async () => {
    await go('/tokens', 'offer.test');
    await until('the automatic sign-in offer', async () =>
      (await closedButtons(browser.pageCdp, 'page-sheet')).some(button => /offer on this site/i.test(button.label)));
    await sleep(700);
    await shadowClick(browser, 'page-sheet', /offer on this site/i);
    await until('the offer to dismiss', async () =>
      !(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => /offer on this site/i.test(button.label)));
    await go('/tokens', 'offer.test');
    await until('login icons after the reload', () => inlineIcon(page, page.locator('#pass')));
    await sleep(1000);
    assert.ok(!(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => /offer on this site/i.test(button.label)));
    await inline('pass');
    await values(page, credentials);
    return 'The site offer stayed suppressed on reload and explicit inline fill still worked';
  });

  test('login-popup-unlock', 'Unlock a locked vault from the toolbar', async () => {
    await go('/tokens');
    await bridge.command('lock');
    try {
      const popup = await browser.popup();
      await unlockPopup(popup);
      await browser.closePopup();
      await inline('pass');
      await values(page, credentials);
      return 'Password unlock restored the popup Login list and the inline menu filled the password';
    } finally { await bridge.command('unlock'); }
  });
  test('login-page-unlock', 'Unlock initiated from the in-page menu', async () => {
    await go('/tokens');
    await bridge.command('lock');
    try {
      await openInline('pass');
      const cursor = bridge.events.length;
      await shadowClick(browser, menu, /Unlock MyPass/i);
      const popup = await browser.popup({open: false});
      assert.ok(!bridge.events.slice(cursor).some(event => event.event === 'unlockRequested'));
      await unlockPopup(popup);
      return 'Inline Unlock opened a browser password prompt and unlocked the vault';
    } finally { await bridge.command('unlock'); }
  });

  test('otp-single', 'TOTP single field found by label and name', async () => {
    await go('/otp-label', 'otp.test');
    await inline('otp');
    return values(page, { otp });
  });
  test('otp-token', 'TOTP field marked one-time-code', async () => {
    await go('/otp-token', 'otp.test');
    await inline('otp');
    return values(page, { otp });
  });
  test('otp-split', 'TOTP distributed across six boxes', async () => {
    await go('/otp-split', 'otp.test');
    await inline('digit0');
    return values(page, Object.fromEntries([...otp].map((digit, i) => [`digit${i}`, digit])));
  }, gap(/digit0=.*expected.*digit1=/, 'Discovery and fill target one OTP element.'));
  test('otp-followup', 'TOTP page following password sign-in', async () => {
    await go('/otp-next', 'otp.test');
    await inline('user');
    await inline('pass');
    await values(page, credentials);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForURL('**/otp-token');
    await inline('otp');
    return values(page, { otp });
  });
  test('otp-automatic', 'Automatic OTP fill or copy after password step', async () => {
    await go('/otp-next', 'otp.test');
    await page.locator('#user').focus();
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await inline('user');
    await inline('pass');
    await values(page, credentials);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForURL('**/otp-token');
    try {
      await until('automatic fill or copy', async () =>
        await page.locator('#otp').inputValue() === otp || await page.evaluate(() => navigator.clipboard.readText()) === otp, 1900);
    } catch (error) {
      if (!error.message.startsWith('Timed out')) throw error;
      throw new Observation('The OTP field and clipboard stayed empty after successful password fill and navigation');
    }
    return 'The expected OTP arrived without picking the Login a second time';
  }, gap(/The OTP field and clipboard stayed empty/, 'The tab does not carry a selected Login forward to auto-fill or copy TOTP after navigation.'));
  test('otp-manual-copy', 'Manual TOTP copy from toolbar', async () => {
    await go('/otp-token', 'otp.test');
    const popup = await browser.popup();
    await popup.click('.totp-circle', undefined, 'right');
    await popup.locate('.totp-circle.copied');
    await popup.close();
    await until('six-digit TOTP on the clipboard', async () =>
      await page.evaluate(() => navigator.clipboard.readText()) === otp);
    return 'Clipboard contained the independent fixture code';
  });
  test('otp-negative', 'TOTP stays out of CVC and postcode', async () => {
    await go('/otp-negative', 'otp.test');
    await inline('otp');
    return values(page, { otp, user: '', pass: '', cvc: '', zip: '' });
  });

  test('card-basic', 'Card number, cardholder, combined expiry and CVC', async () => {
    await go('/card', 'checkout.test');
    await inline('pan', /1111/);
    return values(page, card);
  });
  for (const [month, year] of [['01', '35'], ['1', '2035'], ['jan', '2035']]) {
    test(`card-select-${month}-${year}`, `Card expiry selects ${month} / ${year}`, async () => {
      await go(`/card-select?month=${month}&year=${year}`, 'checkout.test');
      await inline('pan', /1111/);
      return values(page, { pan: card.pan, holder: card.holder, month, year, cvc: card.cvc });
    });
  }
  test('card-split', 'PAN distributed across four four-digit fields', async () => {
    await go('/card-split', 'checkout.test');
    await inline('pan0', /1111/);
    return values(page, { pan0: '4111', pan1: '1111', pan2: '1111', pan3: '1111' });
  }, gap(/No inline icon appeared at #pan0/, 'Checkout grouping requires a unique number field.'));
  test('card-mask', 'Card and expiry input masks', async () => {
    await go('/card-mask', 'checkout.test');
    await inline('pan', /1111/);
    return values(page, { ...card, pan: '4111 1111 1111 1111', expiry: '01 / 35' });
  });
  test('card-save', 'Save a new card after local payment navigation', async () => {
    await go('/card', 'payment.test');
    for (const [key, value] of Object.entries({ ...card, pan: '5555555555554444' })) {
      await page.locator('#' + key).fill(value);
    }
    await page.getByRole('button', { name: 'Pay now', exact: true }).click();
    await page.waitForURL('**/done');
    try {
      await until('save-card sheet', async () =>
        (await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save'));
      await sleep(700);
      await page.screenshot({path: artifact('card-save-offer.png')});
      await shadowClick(browser, 'page-sheet', /^Save$/);
      await until('successful save-card acknowledgement', async () =>
        !(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save'));
    } catch (error) {
      if (!error.message.startsWith('Timed out waiting for')) throw error;
      throw new Observation('Payment completed without a visible actionable save-card sheet');
    }
    await go('/card', 'payment.test');
    await inline('pan', /4444/);
    await values(page, { ...card, pan: '5555555555554444', cvc: '' });
    return 'Saved card reappeared and filled its details. CVC stayed empty on the captured card';
  });
  test('card-cross-origin-frame', 'Card fill in a cross-origin processor iframe', async () => {
    await go('/card-frame', 'checkout.test');
    const frame = page.frameLocator('iframe');
    try {
      await inline('pan', /1111/, frame);
    } catch (error) {
      if (error instanceof Observation) await values(frame, { pan: '', holder: '', expiry: '', cvc: '' });
      throw error;
    }
    return values(frame, card);
  }, gap(/No inline icon appeared at #pan/, 'Payment card suggestions and fill are top-frame-only.'));

  test('identity-basic', 'Given, family, full name, company, split street, city, state, postcode, ISO country, whole phone, email and birthday', async () => {
    await go('/identity', 'identity.test');
    await inline('given', /Lab person/);
    return values(page, identity);
  });
  test('identity-multiline', 'Multiline street and country selected by name', async () => {
    await go('/identity?street&country=name', 'identity.test');
    await inline('given', /Lab person/);
    return values(page, {line1: '12 Example Lane\nUnit 3', country: 'United States'});
  });
  test('identity-phone-split', 'Split phone fills both country code and national number', async () => {
    await go('/phone-split', 'identity.test');
    await inline('given', /Lab person/);
    return values(page, {given: 'Alice', dial: '+1', phone: '2025550123'});
  }, gap(/dial="", expected.*phone=/, 'A preselected dialing code can be respected. The identity fill does not select a country-code value.'));
  test('identity-sections', 'One form keeps shipping and billing separate', async () => {
    await go('/identity-sections', 'identity.test');
    await inline('shipping-given', /Lab person/);
    return values(page, {
      'shipping-given': 'Alice', 'shipping-line1': '12 Example Lane', 'billing-given': '', 'billing-line1': '',
    });
  }, gap(/billing-given=.*billing-line1=/, 'The inline identity fill groups by form owner and fills both sections.'));
  for (const lang of ['uk', 'ru', 'de']) {
    test(`identity-labels-${lang}`, `Identity hints from ${lang} labels without autocomplete`, async () => {
      await go(`/identity?lang=${lang}`, 'identity.test');
      await inline('given', /Lab person/);
      return values(page, { given: 'Alice', family: 'Example', city: 'Example City', phone: '+12025550123' });
    });
  }

  const passkeyHost = 'passkey.test';
  const registered = new Map();
  async function passkeyResult(kind, label, options = {}) {
    await page.locator('#' + kind).click();
    if (label) {
      const target = await until('passkey sheet or real toolbar approval', async () => {
        const buttons = await closedButtons(browser.pageCdp, 'page-sheet');
        if (buttons.some(button => label.test(button.label) || label.test(button.className))) return 'sheet';
        return await browser.popupTarget() ? 'popup' : null;
      }, 3000);
      if (target === 'sheet') {
        // The real sheet requires a continuous 500 ms fresh visibility sample before consent.
        await sleep(650);
        if (options.screenshot) await page.screenshot({path: artifact(options.screenshot)});
        await shadowClick(browser, 'page-sheet', label);
      } else {
        const popup = await browser.popup({open: false});
        await popup.click(options.popupSelector, options.popupText);
      }
    }
    return until(`completed ${kind} ceremony`, async () => {
      const result = await page.locator('#result').evaluate(node => node.value);
      return result !== 'pending' && result;
    }, 5500);
  }

  function verifyPasskey(value, kind, expectedId) {
    if (!value.startsWith('{')) throw new Observation(value);
    const result = JSON.parse(value);
    assert.equal(result.type, 'webauthn.' + kind);
    assert.equal(result.origin, `https://${passkeyHost}:8443`);
    assert.equal(result.challenge, true);
    assert.equal(result.up, true);
    assert.ok(result.id);
    if (expectedId) assert.equal(result.id, expectedId);
    return result;
  }

  async function verifyAssertion(request, registeredCredential) {
    const assertion = verifyPasskey(request, 'get', registeredCredential.id);
    const proof = await page.evaluate(() => window.credentialProof);
    const auth = Buffer.from(proof.authData, 'base64');
    const rpHash = createHash('sha256').update(passkeyHost).digest();
    assert.deepEqual(auth.subarray(0, 32), rpHash);
    const clientHash = createHash('sha256').update(Buffer.from(proof.clientData, 'base64')).digest();
    assert.equal(verify('sha256', Buffer.concat([auth, clientHash]), registeredCredential.publicKey,
      Buffer.from(proof.signature, 'base64')), true);
    return assertion;
  }

  async function register(name) {
    await page.locator('#user').fill(name);
    const first = registered.size === 0;
    const result = await passkeyResult('create', first ? /^Save$/i : /^Save as new entry$/i, {
      popupSelector: first ? '#passkey-save-btn' : '#passkey-replace-as-new-btn, #passkey-save-as-new-btn',
      screenshot: first ? 'passkey-create-sheet.png' : undefined,
    });
    const parsed = verifyPasskey(result, 'create');
    const proof = await page.evaluate(() => window.credentialProof);
    registered.set(name, {
      id: parsed.id,
      publicKey: createPublicKey({key: Buffer.from(proof.publicKey, 'base64'), format: 'der', type: 'spki'}),
    });
    return parsed;
  }

  test('passkey-create', 'WebAuthn create via the extension approval sheet', async () => {
    await go('/passkey', passkeyHost);
    await register('alice');
    return 'Chromium returned a credential ID, matching challenge and origin, and the UP flag';
  });
  test('passkey-get', 'WebAuthn get for the registered credential', async () => {
    if (!registered.has('alice')) throw new Error('Prerequisite passkey-create did not register a credential');
    await go('/passkey', passkeyHost);
    const result = await passkeyResult('get', /^(primary|Approve)$/i, {popupSelector: '#passkey-approve-btn'});
    await verifyAssertion(result, registered.get('alice'));
    return 'Assertion matched credential ID, challenge, origin and RP ID hash. ES256 signature verified';
  });
  test('passkey-multiple', 'Multiple passkeys show a picker and select Bob', async () => {
    if (!registered.has('alice')) throw new Error('Prerequisite passkey-create did not register a credential');
    await go('/passkey', passkeyHost);
    if (!registered.has('bob')) await register('bob');
    await go('/passkey', passkeyHost);
    const result = await passkeyResult('get', /bob/i, {popupSelector: '#passkey-picker-list button', popupText: 'bob'});
    await verifyAssertion(result, registered.get('bob'));
    return 'Selecting Bob returned his credential ID and a signature verified with his registered key';
  });
  test('passkey-cancel', 'Cancel the passkey authorization', async () => {
    await go('/passkey', passkeyHost);
    const result = await passkeyResult('create', /^cancel$/i, {popupSelector: '#passkey-cancel-btn, #passkey-replace-cancel-btn, #passkey-checking-cancel-btn'});
    assert.match(result, /^NotAllowedError/);
    return 'Relying party received NotAllowedError after a trusted Cancel click';
  });
  test('passkey-uv', 'User verification required with fake presence', async () => {
    await go('/passkey?uv=required', passkeyHost);
    const result = await register('uv');
    assert.equal(result.uv, true);
    return 'Required-UV creation succeeded and authenticator flags included UV using fake presence';
  });
  test('passkey-locked', 'Passkey get while locked', async () => {
    await go('/passkey', passkeyHost);
    await bridge.command('lock');
    try {
      const result = await passkeyResult('get');
      assert.match(result, /^NotAllowedError: .*locked/i);
      return 'WebAuthn reported MyPass is locked';
    } finally { await bridge.command('unlock'); }
  });
  test('passkey-conditional', 'Conditional WebAuthn UI on a focused username field', async () => {
    if (!registered.has('alice')) throw new Error('Prerequisite passkey-create did not register a credential');
    await go('/passkey', passkeyHost);
    const available = await page.evaluate(() => PublicKeyCredential.isConditionalMediationAvailable());
    if (!available) throw new Observation('Chromium reported conditional mediation unavailable while the MyPass proxy was attached');
    await page.locator('#conditional').click();
    await page.locator('#user').focus();
    try {
      await shadowClick(browser, 'page-sheet', /^(Approve|primary)$/i);
    } catch (error) {
      if (!error.message.startsWith('Timed out waiting')) throw error;
      throw new Observation('Conditional get presented no selectable MyPass passkey after the username was focused');
    }
    const result = await until('conditional passkey assertion', async () => {
      const value = await page.locator('#result').evaluate(node => node.value);
      return value !== 'pending' && value;
    });
    await verifyAssertion(result, registered.get('alice'));
    return 'Username focus offered and successfully used the saved passkey';
  }, gap(/Chromium reported conditional mediation unavailable while the MyPass proxy was attached/, 'Chromium disables conditional mediation when a WebAuthn request proxy is attached.'));
  return cases;
}
