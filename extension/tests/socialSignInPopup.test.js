// Exercise the popup's site prompt, picker and credential hints through its real event handlers.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openPopup, html } = require('./popupHarness.js');

const login = { id: 'shop', title: 'Shop', username: '', entryType: 'Login', hasTotp: false, hasPasskey: false, identifiers: [] };
const observation = { host: 'example.com', provider: 'x', firstSeen: 199000, lastSeen: 199000 };
const socialReply = { type: 'socialSignIn', enabled: true };
const confirmed = (provider) => ({ ...socialReply, provider, host: observation.host });
const pending = { ...confirmed('github'), unconfirmed: observation };

function sitePopup({ social = pending, credentials = [login], reply, tabUrl } = {}) {
  return openPopup({ tabUrl, reply(message, done) {
    switch (message.type) {
      case 'getCredentials': return { type: 'credentialList', credentials };
      case 'getSocialSignIn': return typeof social === 'function' ? social(done) : social;
      default: return reply ? reply(message, done) : { type: 'ok' };
    }
  } });
}

function activate(popup, id, isTrusted = true) {
  const button = popup.el(id);
  assert.equal(button.type, 'button');
  button.onclick?.({ isTrusted });
}

const actions = (popup) => popup.sent.filter((message) => message.type === 'actOnSocialSignIn');
const row = (popup) => popup.el('site-social-sign-in');
const text = (popup) => popup.el('site-social-sign-in-text').textContent;
const picker = (popup) => popup.el('site-social-sign-in-picker');
const markIn = (element) => element.children.find((child) => child.className === 'credential-text')
  ?.children.find((child) => child.className === 'credential-heading')
  ?.children.find((child) => child.className === 'credential-indicators')
  ?.children.find((child) => child.class === 'social-sign-in-mark');

test('the confirmed row has the existing wording and a provider mark', async () => {
  const popup = sitePopup({ social: confirmed('github') });
  await popup.advance(0);
  assert.equal(popup.sent.find((m) => m.type === 'getSocialSignIn').url, 'https://example.com/');
  assert.equal(row(popup).hidden, false);
  assert.equal(text(popup), 'Signed in with GitHub last time');
  const mark = popup.el('site-social-sign-in-mark').children[0];
  assert.equal(mark.dataset.provider, 'github');
  assert.equal(mark.textContent, 'G');
});

for (const [provider, label] of [['passkey', 'Last time you signed in with a passkey'], ['password', 'Last time you signed in with a password']]) {
  test(`the popup shows ${provider} in its header and credential row`, async () => {
    const popup = sitePopup({ social: confirmed(provider), credentials: [{ ...login, signInProvider: provider }] });
    await popup.advance(0);
    assert.equal(row(popup).hidden, false);
    assert.equal(text(popup), label);
    assert.equal(popup.el('site-social-sign-in-mark').children[0].dataset.provider, provider);
    const credential = popup.el('list').children[0];
    assert.equal(markIn(credential)?.dataset.provider, provider);
  });
}

test('disabled, invalid and unrelated observations do not show a prompt', async () => {
  for (const social of [
    socialReply,
    { ...pending, enabled: false },
    { ...socialReply, provider: 'myspace' },
    { ...socialReply, unconfirmed: { ...observation, host: 'www.example.com' } },
    { type: 'locked' },
  ]) {
    const popup = sitePopup({ social });
    await popup.advance(0);
    assert.equal(row(popup).hidden, true, JSON.stringify(social));
  }
});

for (const credentials of [[], [login]]) {
  test(`${credentials.length === 0 ? 'an empty site list still offers Remember' : 'one Login takes the default path'}`, async () => {
    let social = credentials.length ? pending : { ...socialReply, unconfirmed: observation };
    const popup = sitePopup({ credentials, social: () => social, reply: (message) => {
      if (message.type !== 'actOnSocialSignIn') return { type: 'ok' };
      // The worker drops the observation once confirmed, so the reload reads the saved method.
      social = confirmed('x');
      return social;
    } });
    await popup.advance(0);
    assert.equal(row(popup).hidden, false);
    assert.equal(text(popup), 'Signed in with X last time');
    assert.equal(popup.el('site-social-sign-in-actions').hidden, false);
    for (const id of ['remember', 'dismiss', 'never']) {
      assert.equal(popup.el('social-sign-in-' + id).type, 'button');
    }
    activate(popup, 'social-sign-in-remember', false);
    assert.equal(actions(popup).length, 0);
    activate(popup, 'social-sign-in-remember');
    await popup.advance(0);
    assert.deepEqual(actions(popup)[0], {
      type: 'actOnSocialSignIn', pageUrl: 'https://example.com/', observation, action: 'confirm',
    });
    assert.equal(text(popup), 'Signed in with X last time');
    assert.equal(popup.el('site-social-sign-in-actions').hidden, true);
  });
}

test('multiple matching Logins require an explicit radio choice and keep the prompt on error', async () => {
  const other = { ...login, id: 'other', title: '<Other>', username: 'user@example.com' };
  const card = { ...login, id: 'card', title: 'Card', entryType: 'Card' };
  const popup = sitePopup({ credentials: [login, other, card], reply: () => ({ type: 'error' }) });
  await popup.advance(0);
  assert.match(html, /<fieldset id="site-social-sign-in-picker"[^>]*>\s*<legend data-i18n="socialSignInChooseLogin">/);
  assert.equal(picker(popup).hidden, true);
  activate(popup, 'social-sign-in-remember');
  assert.equal(picker(popup).hidden, false);
  const choices = popup.el('site-social-sign-in-choices').children;
  assert.deepEqual(choices.map((label) => label.children[1].textContent), ['Shop', '<Other> (user@example.com)']);
  const radios = choices.map((label) => label.children[0]);
  assert.deepEqual(radios.map((radio) => radio.type), ['radio', 'radio']);
  assert.equal(radios[0].name, radios[1].name);
  assert.ok(radios.every((radio) => !radio.checked));
  assert.equal(popup.el('social-sign-in-remember').disabled, true);
  activate(popup, 'social-sign-in-remember');
  assert.equal(actions(popup).length, 0);
  radios[1].checked = true;
  radios[1].events.change[0]();
  assert.equal(popup.el('social-sign-in-remember').disabled, false);
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  assert.equal(actions(popup)[0].entryId, 'other');
  assert.equal(row(popup).hidden, false);
  assert.equal(popup.el('site-social-sign-in-actions').hidden, false);
  assert.equal(popup.el('site-social-sign-in-error').hidden, false);
});

for (const action of ['dismiss', 'never']) {
  test(`the ${action} button sends its action and leaves the confirmed fallback`, async () => {
    const popup = sitePopup();
    await popup.advance(0);
    activate(popup, 'social-sign-in-' + action);
    await popup.advance(0);
    assert.equal(actions(popup)[0].action, action);
    assert.equal(Object.hasOwn(actions(popup)[0], 'entryId'), false);
    assert.equal(text(popup), 'Signed in with GitHub last time');
    assert.equal(popup.el('site-social-sign-in-actions').hidden, true);
  });
}

test('a queued confirmation shows the unlock panel and refreshes the site after unlock', async () => {
  let social = pending;
  const popup = sitePopup({ social: () => social, reply: (message) => {
    if (message.type === 'actOnSocialSignIn') return { type: 'queued' };
    if (message.type === 'unlockWithPassword') {
      social = confirmed('x');
      return { type: 'unlocked' };
    }
    return { type: 'unlockOptions' };
  } });
  await popup.advance(0);
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  assert.equal(popup.el('locked-panel').hidden, false);
  assert.equal(row(popup).hidden, true);
  popup.el('unlock-password').value = 'fixture';
  popup.fire('unlock-password', 'input');
  popup.fire('unlock-form', 'submit');
  await popup.advance(0);
  assert.equal(popup.el('locked-panel').hidden, true);
  assert.equal(row(popup).hidden, false);
  assert.equal(text(popup), 'Signed in with X last time');
  assert.equal(popup.el('site-social-sign-in-actions').hidden, true);
});

test('stale lookup and action callbacks cannot take over search', async () => {
  for (const deferred of ['lookup', 'action']) {
    let finish;
    const credentials = [{ ...login, signInProvider: 'x' }, { ...login, id: 'second', signInProvider: 'constructor' }, { ...login, id: 'third' }];
    const popup = sitePopup({
      credentials,
      social: (done) => {
        if (deferred === 'lookup') finish = done;
        else return pending;
      },
      reply: (message, done) => {
        if (message.type === 'actOnSocialSignIn') finish = done;
        if (message.type === 'searchEntries') return { type: 'credentialList', credentials };
      },
    });
    await popup.advance(0);
    const assertMarks = () => {
      const [x, invalid, absent] = popup.el('list').children.map(markIn);
      assert.equal(x.style.backgroundColor, '', 'the row glyph is neutral');
      assert.equal(x['aria-label'], 'Sign in with X');
      assert.equal(invalid, undefined);
      assert.equal(absent, undefined);
    };
    assertMarks();
    if (deferred === 'action') {
      activate(popup, 'social-sign-in-dismiss');
    }
    popup.el('vault-search').value = 'shop';
    popup.fire('vault-search', 'input');
    await popup.advance(0);
    finish(deferred === 'lookup' ? pending : { type: 'queued' });
    await popup.advance(0);
    assert.equal(row(popup).hidden, true);
    assert.equal(popup.el('locked-panel').hidden, true);
    assertMarks();
  }
});

test('site entryType controls Address and Person rows', async () => {
  const credentials = [login, { ...login, id: 'address', entryType: 'Address' }, { ...login, id: 'person', entryType: 'Person' }];
  const https = sitePopup({ credentials });
  await https.advance(0);
  const [loginRow, address, person] = https.el('list').children;
  assert.equal(loginRow.role, undefined);
  const actions = (row) => row.children.find((el) => el.className === 'credential-actions').children;
  assert.equal(actions(address)[0].type, 'button');
  assert.match(actions(address)[0]['aria-label'], /Fill address/);
  assert.equal(actions(person)[0].type, 'button');
  assert.match(actions(person)[0]['aria-label'], /Fill person/);
  assert.equal(actions(person).some((el) => el.className === 'person-address-picker'), true);
  const http = sitePopup({ credentials, tabUrl: 'http://example.com/' });
  await http.advance(0);
  assert.equal(http.el('list').children.length, 1);
  assert.equal(http.el('list').children[0].role, undefined);
  assert.equal(http.sent.some((message) => message.type === 'getSocialSignIn'), false);
});

test('a successful confirmation reloads the site list so the credential marks follow', async () => {
  let credentials = [{ ...login, signInProvider: 'github' }];
  let social = pending;
  const popup = openPopup({ reply(message) {
    switch (message.type) {
      case 'getCredentials': return { type: 'credentialList', credentials };
      case 'getSocialSignIn': return social;
      case 'actOnSocialSignIn':
        credentials = [{ ...login, signInProvider: 'x' }];
        social = confirmed('x');
        return confirmed('x');
      default: return { type: 'ok' };
    }
  } });
  await popup.advance(0);
  const mark = () => markIn(popup.el('list').children[0])?.['aria-label'];
  const loads = () => popup.sent.filter((message) => message.type === 'getCredentials').length;
  assert.equal(mark(), 'Sign in with GitHub');
  const loadsBefore = loads();
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  assert.equal(loads(), loadsBefore + 1);
  assert.equal(mark(), 'Sign in with X');
  assert.equal(text(popup), 'Signed in with X last time');
  assert.equal(popup.el('site-social-sign-in-actions').hidden, true);
});

test('the confirmed header stays visible while the site list reloads after Remember', async () => {
  let credentials = [{ ...login, signInProvider: 'github' }];
  let social = pending;
  let hold = false;
  let finishCredentials;
  let finishLookup;
  const popup = openPopup({ reply(message, done) {
    switch (message.type) {
      case 'getCredentials':
        if (hold) { finishCredentials = done; return undefined; }
        return { type: 'credentialList', credentials };
      case 'getSocialSignIn':
        if (hold) { finishLookup = done; return undefined; }
        return social;
      case 'actOnSocialSignIn':
        credentials = [{ ...login, signInProvider: 'x' }];
        social = confirmed('x');
        hold = true;
        return confirmed('x');
      default: return { type: 'ok' };
    }
  } });
  await popup.advance(0);
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  // The reload is in flight: the credential reply is held.
  assert.equal(typeof finishCredentials, 'function');
  assert.equal(row(popup).hidden, false);
  assert.equal(text(popup), 'Signed in with X last time');
  assert.equal(popup.el('site-social-sign-in-actions').hidden, true);
  // The credential reply repaints the kept header before the fresh lookup answers.
  finishCredentials({ type: 'credentialList', credentials });
  await popup.advance(0);
  assert.equal(typeof finishLookup, 'function');
  assert.equal(row(popup).hidden, false);
  assert.equal(text(popup), 'Signed in with X last time');
  assert.equal(markIn(popup.el('list').children[0])?.['aria-label'], 'Sign in with X');
  finishLookup(confirmed('x'));
  await popup.advance(0);
  assert.equal(row(popup).hidden, false);
  assert.equal(text(popup), 'Signed in with X last time');
  assert.equal(popup.el('site-social-sign-in-actions').hidden, true);
});

test('a context change during the reload drops the kept header', async () => {
  let hold = false;
  let finishCredentials;
  const popup = openPopup({ reply(message, done) {
    switch (message.type) {
      case 'getCredentials':
        if (hold) { finishCredentials = done; return undefined; }
        return { type: 'credentialList', credentials: [login] };
      case 'getSocialSignIn': return hold ? confirmed('x') : pending;
      case 'actOnSocialSignIn': hold = true; return confirmed('x');
      case 'searchEntries': return { type: 'credentialList', credentials: [login] };
      default: return { type: 'ok' };
    }
  } });
  await popup.advance(0);
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  assert.equal(row(popup).hidden, false);
  popup.el('vault-search').value = 'shop';
  popup.fire('vault-search', 'input');
  await popup.advance(0);
  finishCredentials({ type: 'credentialList', credentials: [login] });
  await popup.advance(0);
  assert.equal(row(popup).hidden, true);
});

// A popup whose getCredentials and getSocialSignIn replies are held once Remember succeeded.
function heldReloadPopup(holdOther = () => false) {
  const held = { credentials: [], lookups: [] };
  let hold = false;
  const popup = openPopup({ reply(message, done) {
    switch (message.type) {
      case 'getCredentials':
        if (hold) { held.credentials.push(done); return undefined; }
        return { type: 'credentialList', credentials: [login] };
      case 'getSocialSignIn':
        if (hold) { held.lookups.push(done); return undefined; }
        return pending;
      case 'actOnSocialSignIn': hold = true; return confirmed('x');
      default: return holdOther(message, done) ? undefined : { type: 'ok' };
    }
  } });
  return { popup, held };
}

test('a credential reply from before a lock never reopens the site list or the kept header', async () => {
  const { popup, held } = heldReloadPopup();
  await popup.advance(0);
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  assert.equal(held.credentials.length, 1);
  popup.notifyStorage({ vaultLockedNotice: { newValue: 200_000 } }, 'session');
  await popup.advance(0);
  assert.equal(popup.el('locked-panel').hidden, false);
  assert.equal(row(popup).hidden, true);
  held.credentials[0]({ type: 'credentialList', credentials: [login] });
  await popup.advance(0);
  assert.equal(popup.el('locked-panel').hidden, false);
  assert.equal(popup.el('list-panel').hidden, true);
  assert.equal(row(popup).hidden, true);
  for (const finish of held.lookups) finish({ type: 'locked' });
  await popup.advance(0);
  assert.equal(popup.el('list-panel').hidden, true);
  assert.equal(row(popup).hidden, true);
});

test('a first site lookup answered after a lock leaves the locked panel up', async () => {
  let finish;
  const popup = openPopup({ reply(message, done) {
    if (message.type === 'getCredentials' && !finish) { finish = done; return undefined; }
    if (message.type === 'getCredentials') return { type: 'locked' };
    return { type: 'ok' };
  } });
  await popup.advance(0);
  assert.equal(typeof finish, 'function');
  popup.notifyStorage({ vaultLockedNotice: { newValue: 200_000 } }, 'session');
  await popup.advance(0);
  assert.equal(popup.el('locked-panel').hidden, false);
  finish({ type: 'credentialList', credentials: [login] });
  await popup.advance(0);
  assert.equal(popup.el('locked-panel').hidden, false);
  assert.equal(popup.el('list-panel').hidden, true);
  assert.equal(popup.sent.some((message) => message.type === 'getSocialSignIn'), false);
});

test('entering People and addresses drops the kept header', async () => {
  const identity = [];
  const { popup, held } = heldReloadPopup((message, done) => {
    if (message.type !== 'getIdentityList') return false;
    identity.push(done);
    return true;
  });
  const choose = (title) => popup.el('category-menu').children
    .find((child) => child.textContent.replace('✓ ', '') === title).events.click[0]();
  await popup.advance(0);
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  assert.equal(row(popup).hidden, false);
  choose('People and addresses');
  await popup.advance(0);
  assert.equal(row(popup).hidden, true);
  assert.equal(identity.length, 1);
  choose('This site');
  await popup.advance(0);
  assert.equal(held.credentials.length, 2);
  held.credentials[1]({ type: 'credentialList', credentials: [login] });
  await popup.advance(0);
  assert.equal(popup.el('list-panel').hidden, false);
  // The fresh lookup is still pending, so no cached header is painted.
  assert.equal(held.lookups.length, 1);
  assert.equal(row(popup).hidden, true);
  held.lookups[0](confirmed('x'));
  await popup.advance(0);
  assert.equal(row(popup).hidden, false);
  assert.equal(text(popup), 'Signed in with X last time');
});

test('opening the 2FA picker during the Remember reload keeps the picker', async () => {
  const second = { ...login, id: 'shop-2', title: 'Shop 2' };
  let hold = false;
  let finishCredentials;
  const popup = openPopup({ reply(message, done) {
    switch (message.type) {
      case 'getCredentials':
        if (!hold) return { type: 'credentialList', credentials: [login] };
        if (!finishCredentials) { finishCredentials = done; return undefined; }
        // The 2FA lookup sees two logins, so it opens the picker.
        return { type: 'credentialList', credentials: [login, second] };
      case 'getSocialSignIn': return hold ? confirmed('x') : pending;
      case 'actOnSocialSignIn': hold = true; return confirmed('x');
      default: return { type: 'ok' };
    }
  } });
  await popup.advance(0);
  activate(popup, 'social-sign-in-remember');
  await popup.advance(0);
  assert.equal(typeof finishCredentials, 'function');
  popup.el('totp-paste-input').value = 'JBSWY3DPEHPK3PXP';
  popup.api.handleAddTotpClick('https://example.com/');
  await popup.advance(0);
  const list = popup.el('list');
  assert.equal(list.children.length, 2);
  const pickerRows = list.children.slice();
  finishCredentials({ type: 'credentialList', credentials: [login, second] });
  await popup.advance(0);
  assert.deepEqual(list.children, pickerRows);
  popup.sent.length = 0;
  list.children[0].events.click[0]();
  await popup.advance(0);
  assert.equal(popup.sent.some((message) => message.type === 'fillCredential'), false);
  assert.equal(popup.sent.some((message) => message.type === 'proposeSaveTotp' && message.entryId === 'shop'), true);
});

test('a late 2FA lookup does not replace a search started after Add 2FA', async () => {
  const second = { ...login, id: 'shop-2', title: 'Shop 2' };
  const found = { ...login, id: 'found', title: 'Found' };
  let finishTotpLookup;
  let lookups = 0;
  const popup = openPopup({ reply(message, done) {
    switch (message.type) {
      case 'getCredentials':
        // The second lookup is the Add 2FA one; it answers after the search.
        if (++lookups === 2) { finishTotpLookup = done; return undefined; }
        return { type: 'credentialList', credentials: [login] };
      case 'getSocialSignIn': return pending;
      case 'searchEntries': return { type: 'credentialList', credentials: [found] };
      default: return { type: 'ok' };
    }
  } });
  await popup.advance(0);
  popup.el('totp-paste-input').value = 'JBSWY3DPEHPK3PXP';
  popup.api.handleAddTotpClick('https://example.com/');
  await popup.advance(0);
  assert.equal(typeof finishTotpLookup, 'function');
  popup.el('vault-search').value = 'found';
  popup.fire('vault-search', 'input');
  await popup.advance(0);
  const list = popup.el('list');
  // The search shows its one result; the 2FA picker would show two rows.
  assert.equal(list.children.length, 1);
  const searchRows = list.children.slice();
  finishTotpLookup({ type: 'credentialList', credentials: [login, second] });
  await popup.advance(0);
  assert.deepEqual(list.children, searchRows);
  popup.sent.length = 0;
  list.children[0].events.click?.[0]?.();
  await popup.advance(0);
  assert.equal(popup.sent.some((message) => message.type === 'proposeSaveTotp'), false);
});
