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

const digits = Object.fromEntries([...otp].map((digit, i) => [`digit${i}`, digit]));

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
    let previous;
    try {
      icon = await until(`inline icon for #${id}`, async () => {
        const point = await inlineIcon(scope, field);
        const stable = point && previous && Math.abs(point.x - previous.x) <= 1 && Math.abs(point.y - previous.y) <= 1;
        previous = point;
        return stable ? point : null;
      }, 2200);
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
    if (!options?.withoutIcon) await until('content scripts loaded on the target page', async () =>
      await page.locator('[data-mypass-inline-icon]').count() > 0);
    const readFields = () => page.locator('input').evaluateAll(nodes => nodes.map(node => node.value));
    const relevant = await readFields();
    const popup = await browser.popup(options);
    const cursor = bridge.events.length;
    await popup.click('#list li .credential-title', row);
    await until('the real popup selection to change a form control', async () => {
      const notified = bridge.events.slice(cursor).some(event => event.event === 'credentialFilled');
      if (!notified) return false;
      const actual = await readFields();
      return actual.some((value, i) => value !== relevant[i]);
    }, 1100);
    await until('the filled popup to close', async () => !await browser.popupTarget());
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
  test('login-continuation-edited', 'Editing the filled username forgets the selected account', async () => {
    await go('/steps-user', 'shop.multi.test');
    await inline('user', /Lab bob/);
    await values(page, { user: 'bob' });
    await page.locator('#user').fill('someone-else');
    await go('/steps-password', 'auth.multi.test');
    await openInline('pass');
    const rows = await until('two candidate rows', async () => {
      const buttons = (await closedButtons(browser.pageCdp, menu)).filter(button => button.text.includes('Lab '));
      return buttons.length === 2 ? buttons : false;
    });
    assert.match(rows[0].text, /Lab alice/);
    return values(page, { pass: '' });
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
  test('login-popup-route-change', 'A toolbar fill follows its document through a route change', async () => {
    await go('/controlled');
    await until('content scripts loaded', async () => await page.locator('[data-mypass-inline-icon]').count() > 0);
    const popup = await browser.popup();
    await popup.locate('#list li .credential-title', 'Lab alice');
    await page.evaluate(() => history.pushState({}, '', '/controlled?step=2'));
    await popup.click('#list li .credential-title', 'Lab alice');
    await until('the filled password', async () => await page.locator('#pass').inputValue() === credentials.pass);
    return values(page, credentials);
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

  for (const path of ['localized-login', 'unhinted-login', 'mislabeled-login', 'two-masked-login', 'split-shadow-login']) {
    test('login-finding-' + path, 'Inline fill on ' + path, async () => {
      await go('/' + path);
      const identifier = path === 'localized-login' || path === 'unhinted-login';
      await inline(identifier ? 'identifier' : 'pass');
      return values(page, { [identifier ? 'identifier' : 'user']: credentials.user, pass: credentials.pass });
    });
  }

  async function waitForLoginSubmitSlot() {
    // These fixtures share one tab. Wait for the worker's actual claim to expire;
    // time spent preparing and delivering the previous click is variable.
    await until('the previous login submission to leave the worker throttle', () =>
      browser.worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab) return false;
        const claim = loginSubmitClaims.get(tab.id);
        return !claim || Date.now() - claim.at >= LOGIN_COMPARE_INTERVAL_MS;
      }));
  }
  async function submitLogin(host, password, expectedPrompt = true, path = '/save-inline', username = 'alice', prepare) {
    await go(path, host);
    await page.locator('#pass').focus();
    await until('the extension initialized on the password control', () => inlineIcon(page, page.locator('#pass')));
    const user = page.locator('#user, #identifier');
    if (await user.count()) await user.fill(username);
    const change = path.startsWith('/change-');
    if (change && !prepare) {
      await page.locator('#new').fill(password);
      await page.locator('#confirm').fill(password);
    }
    if (prepare) await prepare();
    await page.locator('#pass').fill(change ? credentials.pass : password);
    await waitForLoginSubmitSlot();
    const previous = await browser.worker.evaluate(async () => {
      const records = (await chrome.storage.session.get('pendingPrompts')).pendingPrompts || [];
      return records.filter(record => record.kind === 'saveLogin').map(record => record.id);
    });
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    if (path === '/login-landing-slow') {
      await sleep(900);
      const early = await browser.worker.evaluate(async ids => {
        const { pendingPrompts = [] } = await chrome.storage.session.get('pendingPrompts');
        return pendingPrompts.some(record => record.kind === 'saveLogin' && !ids.includes(record.id));
      }, previous);
      assert.equal(early, false, 'the prompt must wait for the landing document');
    }
    await page.locator('#submitted').waitFor();
    let pending;
    try {
      pending = await until('a save record for this form', () =>
        browser.worker.evaluate(async ids => {
          const records = (await chrome.storage.session.get('pendingPrompts')).pendingPrompts || [];
          const record = records.find(record => record.kind === 'saveLogin' && !ids.includes(record.id));
          return record?.id;
        }, previous), expectedPrompt ? 5000 : 1600);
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

  for (const [id, host, path, prepare] of [
    ['sibling', 'shop.example.test', '/login-landing-sibling'],
    ['slow', 'change.test', '/login-landing-slow'],
    ['no-user', 'change.test', '/change-no-user'],
    ['localized-save', 'change.test', '/localized-save'],
    ['generated-change', 'change.test', '/change-inline', () => inline('new', /Generate password/i)],
    ['revealed', 'change.test', '/revealed-login', () => page.locator('#reveal').click()],
  ]) {
    test('login-finding-' + id, 'Password update on ' + id, async () => {
      const popup = await submitLogin(host, 'replacement-fixture-password', true, path, 'alice', prepare);
      await popup.locate('.pc-card button', 'Update password');
      await popup.click('.pc-card button', 'Not now');
      return 'The password update reached the browser prompt';
    });
  }

  test('login-finding-still-form', 'A visible login form prevents a success inference', async () => {
    await assert.rejects(submitLogin('change.test', 'wrong-guess', false, '/still-login'), Observation);
    return 'No prompt was created while the password form remained visible';
  });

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
    await until('the toolbar Never exception to persist', () => browser.worker.evaluate(async () =>
      (await chrome.storage.local.get('loginSaveNeverHosts')).loginSaveNeverHosts?.includes('never.test')));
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
  async function submitForPageCard(host, password) {
    await go('/save-inline', host);
    const field = page.locator('#pass');
    await field.focus();
    await until('the extension initialized on the password control', () => inlineIcon(page, field));
    await page.locator('#user').fill('alice');
    await field.fill(password);
    await waitForLoginSubmitSlot();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('#submitted').waitFor();
  }

  test('login-page-card-update', 'A visible page card offers to update a password', async () => {
    await submitForPageCard('change.test', 'page-card-replacement');
    const card = await until('visible Update password card', async () =>
      (await closedButtons(browser.pageCdp, 'page-sheet')).find(button => button.label === 'Update password'));
    assert.equal(card.visible, true);
    assert.ok(!await browser.popupTarget() && !await browser.promptTarget(), 'the page card is the only open browser surface');
    await page.screenshot({path: artifact('login-page-card-visible.png')});
    await sleep(900);
    const cursor = bridge.events.length;
    await shadowClick(browser, 'page-sheet', /^Update password$/);
    await bridge.event('loginProposal', cursor);
    await until('the update card to close', async () =>
      !(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Update password'));
    return 'A real click on the visible page card sent the bound Update proposal';
  });

  test('login-page-card-never', 'A real page card Never click suppresses later saves on that host', async () => {
    const host = 'never-card.test';
    await submitForPageCard(host, 'first-fixture-password');
    await until('visible Save password card', async () =>
      (await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save password'));
    await sleep(900);
    await shadowClick(browser, 'page-sheet', /^Never for this site$/);
    await until('the page card Never exception to persist', () => browser.worker.evaluate(async name =>
      (await chrome.storage.local.get('loginSaveNeverHosts')).loginSaveNeverHosts?.includes(name), host));
    await until('the save card to close', async () =>
      !(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save password'));
    await submitForPageCard(host, 'second-fixture-password');
    await sleep(1100);
    assert.ok(!(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save password'));
    return 'The visible Never action suppressed the next page card';
  });

  test('login-never-offer', 'Never offer sign-in on this host', async () => {
    await go('/tokens', 'offer.test');
    await until('the automatic sign-in offer', async () =>
      (await closedButtons(browser.pageCdp, 'page-sheet')).some(button => /^Never for this site$/.test(button.label)));
    await sleep(700);
    await shadowClick(browser, 'page-sheet', /^Never for this site$/);
    await until('the offer to dismiss', async () =>
      !(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => /^Never for this site$/.test(button.label)));
    await go('/tokens', 'offer.test');
    await until('login icons after the reload', () => inlineIcon(page, page.locator('#pass')));
    await sleep(1000);
    assert.ok(!(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => /^Never for this site$/.test(button.label)));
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
      try {
        await unlockPopup(popup);
      } catch (error) {
        const panel = await popup.evaluate('document.body.innerText.trim().split("\n").slice(0, 8).join(" | ")').catch(() => '');
        throw new Error(`${error.message}. First popup displayed: ${panel}`);
      }
      return 'The first popup opened by inline Unlock listed the site logins after unlocking';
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
    return values(page, digits);
  });
  for (const [kind, name] of [['advance', 'moves the focus itself'], ['paste', 'takes a paste in its first box'], ['rerender', 'replaces its boxes on every input']]) {
    test(`otp-split-${kind}`, `Split code in a widget that ${name}`, async () => {
      await go(`/otp-widget?kind=${kind}`, 'otp.test');
      await inline('digit0');
      await values(page, digits);
      const events = await page.evaluate(() => window.events);
      assert.deepEqual(Array.from(new Set(events)), [0, 1, 2, 3, 4, 5], 'one input event per box, in order');
      return 'Each box received its own digit and input event';
    });
  }

  // Fills both login fields with one explicit choice. The next document is `to`.
  async function signIn(to) {
    await go(`/otp-next?to=${encodeURIComponent(to)}`, 'otp.test');
    await inline('user');
    await values(page, credentials);
  }
  async function submitTo(to) {
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForURL(`**${to}`);
  }
  async function staysEmpty(...ids) {
    await sleep(1300);
    const filled = [];
    for (const id of ids) if (await page.locator('#' + id).inputValue() !== '') filled.push(id);
    assert.deepEqual(filled, [], 'fields that had to stay empty');
  }
  async function setting(fillOneTimeCodes) {
    await browser.worker.evaluate(async (value) => {
      const { mypassAutofillSettings: stored } = await chrome.storage.local.get('mypassAutofillSettings');
      await chrome.storage.local.set({ mypassAutofillSettings: { ...stored, fillOneTimeCodes: value } });
    }, fillOneTimeCodes);
  }

  test('otp-followup', 'With automatic codes off, a second choice fills the next page', async () => {
    await setting(false);
    try {
      await signIn('/otp-token');
      await submitTo('/otp-token');
      await staysEmpty('otp');
      await inline('otp');
      return await values(page, { otp });
    } finally { await setting(true); }
  });
  test('otp-automatic', 'Automatic code on the page after the password, once', async () => {
    await signIn('/otp-token');
    await page.evaluate(() => navigator.clipboard.writeText('untouched'));
    await submitTo('/otp-token');
    await values(page, { otp });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'untouched');
    assert.match(page.url(), /otp-token$/, 'the code form was not submitted');
    await page.reload();
    await staysEmpty('otp');
    return 'The code arrived without a second choice, was not submitted, and a reload got none';
  });
  test('otp-automatic-after-choice', 'A code chosen by hand is the only one', async () => {
    await go('/otp-token', 'otp.test');
    await inline('otp');
    await values(page, { otp });
    await go('/otp-label', 'otp.test');
    await staysEmpty('otp');
    return 'The next page with a code field stayed empty';
  });
  test('otp-automatic-same-page', 'Automatic code on a step of the same document', async () => {
    await go('/otp-same-page', 'otp.test');
    await inline('pass');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    return values(page, { otp });
  });
  test('otp-automatic-split', 'Automatic code in six boxes', async () => {
    await signIn('/otp-boxes');
    await submitTo('/otp-boxes');
    return values(page, digits);
  });
  test('otp-shadow-split', 'Manual split code fill in open shadow DOM', async () => {
    await go('/otp-shadow', 'otp.test');
    await inline('digit0');
    return values(page, digits);
  });
  test('otp-shadow-popup', 'The toolbar fills a focused shadow widget with no space for an icon', async () => {
    await go('/otp-shadow?narrow', 'otp.test');
    await page.locator('#digit0').focus();
    await fillPopup('Lab alice', { withoutIcon: true });
    return values(page, digits);
  });
  test('otp-automatic-shadow', 'The next step in an open shadow root receives the code', async () => {
    await signIn('/otp-shadow');
    await submitTo('/otp-shadow');
    return values(page, digits);
  });
  test('otp-automatic-same-frame', 'Only the same-origin frame used for login receives the code', async () => {
    await go('/otp-in-frames', 'otp.test');
    const login = page.frameLocator('iframe[title="Login frame"]');
    const other = page.frameLocator('iframe[title="Other frame"]');
    await inline('pass', /Lab alice/, login);
    await values(login, credentials);
    await login.getByRole('button', { name: 'Continue', exact: true }).click();
    await values(login, { otp });
    assert.equal(await other.locator('#otp').inputValue(), '');
    return 'The login frame received its code and the other frame stayed empty';
  });
  test('otp-automatic-subdomain', 'Automatic code on another host of the site', async () => {
    await signIn('/otp-token');
    await go('/otp-token', 'login.otp.test');
    return values(page, { otp });
  });
  test('otp-automatic-wrong-site', 'No code on another site, nor after coming back', async () => {
    await signIn('/otp-token');
    await go('/otp-token', 'unrelated.test');
    await staysEmpty('otp');
    await go('/otp-token', 'otp.test');
    await staysEmpty('otp');
    await signIn('/otp-token');
    await go('/otp-token', 'otp.test', true);
    await staysEmpty('otp');
    return 'Another site and plain HTTP got no code and ended the wait';
  });
  test('otp-automatic-other-tab', 'No code in another tab', async () => {
    await signIn('/otp-token');
    const other = await browser.context.newPage();
    try {
      await other.goto('https://otp.test:8443/otp-token');
      await other.bringToFront();
      await sleep(1300);
      assert.equal(await other.locator('#otp').inputValue(), '');
    } finally { await other.close(); }
    await page.bringToFront();
    await submitTo('/otp-token');
    await values(page, { otp });
    return 'The other tab stayed empty and the tab of the login got its code';
  });
  test('otp-automatic-expired', 'No code after the two-minute window', async () => {
    await signIn('/otp-token');
    await browser.worker.evaluate(() => { globalThis.labNow = Date.now; Date.now = () => globalThis.labNow.call(Date) + 120_000; });
    try {
      await submitTo('/otp-token');
      await staysEmpty('otp');
    } finally { await browser.worker.evaluate(() => { Date.now = globalThis.labNow; }); }
    return 'Two minutes later by the clock of the worker the field stayed empty';
  });
  test('otp-automatic-locked', 'No code when the vault locked between the steps', async () => {
    await signIn('/otp-token');
    await bridge.command('lock');
    try {
      await submitTo('/otp-token');
      await staysEmpty('otp');
    } finally { await bridge.command('unlock'); }
    await page.reload();
    await staysEmpty('otp');
    await signIn('/otp-token');
    await bridge.command('lock');
    await bridge.command('unlock');
    await submitTo('/otp-token');
    await staysEmpty('otp');
    return 'A lock ended the wait, also when the vault was unlocked again before the next page';
  });
  test('otp-automatic-decoys', 'Automatic code goes only into a certain code field', async () => {
    const decoys = ['backup', 'promo', 'zip', 'pin0', 'pin1', 'pin2', 'pin3'];
    await signIn('/otp-decoys');
    await submitTo('/otp-decoys');
    await staysEmpty(...decoys);
    for (const path of ['/otp-sms', '/otp-offscreen']) {
      await signIn(path);
      await submitTo(path);
      await staysEmpty('otp');
    }
    await signIn('/otp-decoys?real');
    await submitTo('/otp-decoys?real');
    await values(page, { otp });
    await staysEmpty(...decoys);
    return 'Backup, promo, postcode, PIN, SMS and off-screen fields stayed empty';
  });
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
  });
  test('card-split-amex', 'Fifteen-digit number across 4-6-5 fields', async () => {
    await go('/card-amex', 'checkout.test');
    await inline('pan0', /0005/);
    return values(page, { pan0: '3782', pan1: '822463', pan2: '10005', expiry: '01/35' });
  });
  test('card-split-mismatch', 'A sixteen-digit card leaves 4-6-5 fields alone', async () => {
    await go('/card-amex', 'checkout.test');
    await inline('pan0', /1111/);
    await sleep(700);
    return values(page, { pan0: '', pan1: '', pan2: '' });
  });
  test('card-duplicate', 'Two whole number fields form no checkout', async () => {
    await go('/card-duplicate', 'checkout.test');
    try {
      await openInline('pan');
    } catch (error) {
      if (!(error instanceof Observation)) throw error;
      return 'No icon appeared, so no card can go into an unknown field';
    }
    throw new Error('An icon appeared beside one of two card number fields');
  });
  test('card-gift', 'Gift and loyalty numbers beside the payment card', async () => {
    await go('/card-gift', 'checkout.test');
    await inline('pan', /1111/);
    return values(page, { ...card, gift: '', loyalty: '' });
  });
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
  test('card-save-split', 'Save a new card typed into four fields', async () => {
    await go('/card-split', 'payment.test');
    for (const [index, value] of ['4012', '8888', '8888', '1881'].entries()) await page.locator('#pan' + index).fill(value);
    await page.locator('#expiry').fill('01/35');
    await page.getByRole('button', { name: 'Pay now', exact: true }).click();
    await page.waitForURL('**/done');
    await until('save-card sheet', async () =>
      (await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save'));
    await sleep(700);
    await shadowClick(browser, 'page-sheet', /^Save$/);
    await until('successful save-card acknowledgement', async () =>
      !(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save'));
    await go('/card', 'payment.test');
    await inline('pan', /1881/);
    return values(page, { pan: '4012888888881881', expiry: '01/35' });
  });
  test('card-split-shadow', 'A split card can be captured and filled within an open shadow root', async () => {
    const path = '/card-split?shadow';
    const splitCard = { pan0: '4000', pan1: '0000', pan2: '0000', pan3: '0002', expiry: '01/35' };
    await go(path, 'payment.test');
    for (const [id, value] of Object.entries(splitCard)) await page.locator('#' + id).fill(value);
    await page.getByRole('button', { name: 'Pay now', exact: true }).click();
    await page.waitForURL('**/done');
    await until('save-card sheet', async () =>
      (await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save'));
    await sleep(700);
    await shadowClick(browser, 'page-sheet', /^Save$/);
    await until('successful save-card acknowledgement', async () =>
      !(await closedButtons(browser.pageCdp, 'page-sheet')).some(button => button.label === 'Save'));
    await go(path, 'payment.test');
    await inline('pan0', /0002/);
    return values(page, splitCard);
  });
  async function hostedCardPopup({ pickRecipient = false, split = false } = {}) {
    const popup = await browser.popup();
    await popup.click('#hosted-card-open');
    if (pickRecipient) await popup.click('.hosted-card-recipient', 'processor.test:8443');
    await popup.locate('.hosted-card-choice', '1111');
    const text = await popup.evaluate("document.getElementById('hosted-card-panel').innerText");
    assert.match(text, /Top page\s+checkout\.test:8443/);
    assert.match(text, /Recipient\s+processor\.test:8443/);
    if (split) assert.ok(text.includes('3 frames from the same origin'));
    return popup;
  }

  test('card-cross-origin-frame', 'Card fill in a cross-origin processor iframe', async () => {
    await go('/card-frame', 'checkout.test');
    const frame = page.frameLocator('iframe');
    const popup = await hostedCardPopup();
    await values(frame, { pan: '', holder: '', expiry: '', cvc: '' });
    assert.equal(await frame.locator('[data-mypass-inline-panel]').count(), 0);
    await popup.click('.hosted-card-choice', '1111');
    return values(frame, card);
  });
  test('card-cross-origin-frame-nested', 'The approval names a merchant frame around the processor', async () => {
    await go('/card-frame-nested', 'checkout.test');
    const popup = await hostedCardPopup();
    const text = await popup.evaluate("document.getElementById('hosted-card-hosts').innerText");
    assert.match(text, /Inside a frame from\s+other-processor\.test:8443/);
    return 'Verified the intermediate merchant host beside the recipient';
  });
  test('card-cross-origin-frame-split', 'Split same-origin siblings receive one field each', async () => {
    await go('/card-frame-split', 'checkout.test');
    const popup = await hostedCardPopup({ split: true });
    await popup.click('.hosted-card-choice', '1111');
    for (const id of ['pan', 'expiry', 'cvc']) await values(page.frameLocator(`iframe[title="${id}"]`), { [id]: card[id] });
    return 'Verified the number, expiry and CVC in three sibling frames';
  });
  test('card-cross-origin-frame-other', 'An adjacent frame of another origin stays empty', async () => {
    await go('/card-frame-split?other', 'checkout.test');
    const hostile = page.frameLocator('iframe[title="Other origin"]');
    const popup = await hostedCardPopup({ pickRecipient: true, split: true });
    await popup.click('.hosted-card-choice', '1111');
    await values(page.frameLocator('iframe[title="pan"]'), { pan: card.pan });
    await values(page.frameLocator('iframe[title="cvc"]'), { cvc: card.cvc });
    return values(hostile, { cvc: '' });
  });
  test('card-cross-origin-frame-refusals', 'Opaque, hidden and tiny frames are ineligible in Chromium', async () => {
    await go('/card-frame-refusals', 'checkout.test');
    const popup = await browser.popup();
    await popup.click('#hosted-card-open');
    await popup.locate('#hosted-card-status', 'No card was filled');
    assert.equal(await popup.evaluate("document.querySelectorAll('.hosted-card-choice').length"), 0);
    return 'No option appeared for any of the three ineligible frames';
  });
  test('card-cross-origin-frame-navigation', 'Navigation between the card choice and write aborts delivery', async () => {
    await go('/card-frame', 'checkout.test');
    const popup = await hostedCardPopup();
    // Hold the post-resolution frame check. The real worker and bridge handle everything else.
    await browser.worker.evaluate(() => {
      const original = chrome.tabs.sendMessage;
      const gate = { entered: false, writes: 0 };
      const paused = new Promise(resolve => { gate.release = resolve; });
      gate.restore = () => { chrome.tabs.sendMessage = original; };
      globalThis.labHostedCardGate = gate;
      chrome.tabs.sendMessage = async (id, message, target) => {
        if (message.type === 'hostedCardCheck') { gate.entered = true; await paused; }
        if (message.type === 'hostedCardWrite') gate.writes++;
        return original(id, message, target);
      };
    });
    try {
      await popup.click('.hosted-card-choice', '1111');
      await until('hosted frame check after native resolution', () =>
        browser.worker.evaluate(() => globalThis.labHostedCardGate.entered));
      const replacement = page.waitForEvent('framenavigated', frame => frame.url().includes('/card?replaced'));
      await page.locator('iframe').evaluate(iframe => { iframe.src += '?replaced'; });
      await replacement;
      await browser.worker.evaluate(() => globalThis.labHostedCardGate.release());
      await popup.locate('#hosted-card-status', 'No card was filled');
      assert.equal(await browser.worker.evaluate(() => globalThis.labHostedCardGate.writes), 0);
      return values(page.frameLocator('iframe'), { pan: '', holder: '', expiry: '', cvc: '' });
    } finally {
      await browser.worker.evaluate(() => {
        globalThis.labHostedCardGate.release();
        globalThis.labHostedCardGate.restore();
        delete globalThis.labHostedCardGate;
      });
    }
  });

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
  });
  test('identity-phone-countries', 'Dialing code chosen by country, also for a shared code', async () => {
    await go('/phone-split?dial=countries', 'identity.test');
    await inline('given', /Lab person/);
    await values(page, {given: 'Alice', dial: 'US', phone: '2025550123'});
    await go('/phone-split?dial=countries', 'identity.test');
    await inline('given', /Lab Berlin/);
    return values(page, {given: 'Erika', dial: 'DE', phone: '30 1234567'});
  });
  test('identity-phone-missing', 'A dialing code that is not offered stays blank', async () => {
    await go('/phone-split?dial=missing', 'identity.test');
    await inline('given', /Lab Berlin/);
    return values(page, {given: 'Erika', dial: '', phone: '30 1234567'});
  });
  const sections = {
    '': 'tokens', '?billing-first': 'tokens, billing first', '?labels': 'legends only', '?labels&billing-first': 'legends only, billing first',
    '?shadow': 'open shadow root',
  };
  for (const [query, name] of Object.entries(sections)) {
    test(`identity-sections${query.replace(/\W+/g, '-')}`, `Shipping and billing stay apart (${name})`, async () => {
      const filled = (section, given, line1, zip) =>
        ({ [`${section}-given`]: given, [`${section}-line1`]: line1, [`${section}-zip`]: zip });
      await go('/identity-sections' + query, 'identity.test');
      await inline('shipping-given', /Lab person/);
      await values(page, { ...filled('shipping', 'Alice', '12 Example Lane', '90210'), ...filled('billing', '', '', '') });
      await inline('billing-given', /Lab Berlin/);
      await values(page, { ...filled('shipping', 'Alice', '12 Example Lane', '90210'), ...filled('billing', 'Erika', 'Musterweg 7', '10115') });
      assert.equal(await page.locator('#same').isChecked(), false);
      return 'Each choice filled its own section and the checkbox stayed as it was';
    });
  }
  test('identity-german', 'German address with labels only', async () => {
    await go('/identity?lang=de', 'identity.test');
    await inline('given', /Lab Berlin/);
    return values(page, { given: 'Erika', family: 'Muster', line1: 'Musterweg 7', city: 'Berlin', zip: '10115', country: '', region: '' });
  });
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
        if (options.screenshot) await page.screenshot({path: artifact(options.screenshot)});
        await shadowClick(browser, 'page-sheet', label, { stableVisibility: true });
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
