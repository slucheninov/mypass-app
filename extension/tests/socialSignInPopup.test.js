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
const markIn = (element) => element.children.find((child) => child.class === 'social-sign-in-mark');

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
    const social = credentials.length ? pending : { ...socialReply, unconfirmed: observation };
    const popup = sitePopup({ credentials, social, reply: () => confirmed('x') });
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
      assert.equal(x.style.backgroundColor, '#000000');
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
  assert.equal(address.role, 'button');
  assert.equal(person.role, 'button');
  assert.equal(person.children.some((el) => el.className === 'person-address-picker'), true);
  const http = sitePopup({ credentials, tabUrl: 'http://example.com/' });
  await http.advance(0);
  assert.equal(http.el('list').children.length, 1);
  assert.equal(http.el('list').children[0].role, undefined);
  assert.equal(http.sent.some((message) => message.type === 'getSocialSignIn'), false);
});
