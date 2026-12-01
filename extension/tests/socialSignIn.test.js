// Social sign-in detection, trusted-click recording, highlight selection and the pending queue.
const assert = require('node:assert');
const { test } = require('node:test');
const social = require('../shared/social-sign-in.js');

// ---- a tiny DOM: enough for closest(), querySelectorAll() and contains() ---------------------
function matchesSimple(el, simple) {
  const re = /^([a-z0-9-]*)((?:\[[^\]]+\]|\.[A-Za-z0-9_-]+|#[A-Za-z0-9_-]+)*)$/;
  const parts = simple.trim().match(re);
  if (!parts) throw new Error('unsupported selector ' + simple);
  if (parts[1] && el.tagName.toLowerCase() !== parts[1]) return false;
  for (const piece of parts[2].match(/\[[^\]]+\]|\.[A-Za-z0-9_-]+|#[A-Za-z0-9_-]+/g) || []) {
    if (piece[0] === '.') {
      if (!(' ' + (el.getAttribute('class') || '') + ' ').includes(' ' + piece.slice(1) + ' ')) return false;
    } else if (piece[0] === '#') {
      if (el.getAttribute('id') !== piece.slice(1)) return false;
    } else {
      const [name, value] = piece.slice(1, -1).split('=');
      const actual = el.getAttribute(name);
      if (actual === null) return false;
      if (value !== undefined && actual !== value.replace(/^"|"$/g, '')) return false;
    }
  }
  return true;
}

function el(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    children: [],
    parentElement: null,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    get textContent() {
      return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join(' ');
    },
    matches(selector) { return selector.split(',').some((simple) => matchesSimple(this, simple)); },
    closest(selector) {
      for (let at = this; at; at = at.parentElement) if (at.matches(selector)) return at;
      return null;
    },
    contains(other) {
      for (let at = other; at; at = at.parentElement) if (at === this) return true;
      return false;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (parent) => {
        for (const child of parent.children) {
          if (typeof child === 'string') continue;
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  };
  for (const child of children) {
    if (typeof child !== 'string') child.parentElement = node;
    node.children.push(child);
  }
  return node;
}

const PAGE = 'https://shop.example/login';
const click = (target, isTrusted = true) => ({ isTrusted, target });

// X links must match the complete host and an OAuth path segment over HTTPS.
for (const target of ['x.com/i/oauth2', 'twitter.com/i/oauth2', 'api.twitter.com/oauth', 'api.x.com/oauth']) {
  const authorize = 'https://' + target + '/authorize';
  assert.strictEqual(social.providerFromHref(authorize, PAGE), 'x', authorize);
  assert.strictEqual(social.providerFromHref('https://' + target + '?client_id=1', PAGE), 'x', target);
  assert.strictEqual(social.providerFromHref('https://' + target + 'fake', PAGE), null, target);
  assert.strictEqual(social.providerFromHref('http://' + target + '/authorize', PAGE), null, target);
  assert.strictEqual(social.providerFromFrameSrc(authorize, PAGE), null, authorize);
}
for (const href of ['https://x.com.evil.example/i/oauth2/authorize', 'https://login.twitter.com/i/oauth2/authorize',
  'https://twitter.com@evil.example/i/oauth2/authorize', 'https://not-api.x.com/oauth/authorize',
  'https://api.twitter.com/i/oauth2/authorize', 'https://www.x.com/i/oauth2/authorize',
  'https://mobile.twitter.com/i/oauth2/authorize']) {
  assert.strictEqual(social.providerFromHref(href, PAGE), null, href);
}

for (const host of ['twitter.com', 'api.twitter.com', 'x.com']) {
  for (const action of ['authenticate', 'authorize']) {
    const endpoint = `https://${host}/oauth/${action}`;
    test(`recognizes the X OAuth 1.0a target ${endpoint}`, () => {
      const href = endpoint + '?oauth_token=example';
      assert.strictEqual(social.providerFromHref(href, PAGE), 'x', href);
      const link = el('a', { href }, ['Sign in with Twitter']);
      assert.deepStrictEqual(social.detect(link, PAGE), { provider: 'x', score: 2 });
    });
    test(`requires a path boundary after ${endpoint}`, () => {
      const href = endpoint + '-extra';
      assert.strictEqual(social.providerFromHref(href, PAGE), null, href);
      assert.strictEqual(social.detect(el('a', { href }, ['Sign in with Twitter']), PAGE), null, href);
    });
  }
}

test('X OAuth targets use the normalized host and path', () => {
  for (const href of ['https://x.com./i/oauth2/authorize', 'https://api.twitter.com./OAuth/Authorize']) {
    assert.strictEqual(social.providerFromHref(href, PAGE), 'x', href);
  }
});

test('X matches same-origin auth paths ending at a segment boundary', () => {
  for (const href of ['/auth/twitter', '/users/auth/twitter', '/auth/x', '/auth/x/callback', '/oauth2/x/start',
    '/auth/x?next=/', '/auth/twitter#login']) {
    assert.strictEqual(social.providerFromHref(href, PAGE), 'x', href);
    assert.strictEqual(social.detect(el('a', { href }), PAGE)?.provider, 'x', href);
  }
});

for (const href of ['/auth/twitterish', '/auth/xero', '/auth/x-ray', '/auth/x_y', '/auth/twitter.callback',
  'https://unrelated.example/auth/twitter', 'https://x.com/auth/twitter']) {
  test(`X ignores the auth path ${href}`, () => {
    assert.strictEqual(social.providerFromHref(href, PAGE), null, href);
    assert.strictEqual(social.detect(el('a', { href }), PAGE), null, href);
  });
}

test('X ignores an auth path on a sibling origin', () => {
  assert.strictEqual(social.providerFromHref('https://auth.example.com/auth/x', 'https://www.example.com/login'), null);
});

for (const label of ['Continue with X.', 'Log in with X →', 'Sign in with X (Twitter)', 'Sign in with X / Twitter',
  'Login with X account', 'with X account', 'Sign in with 𝕏', 'Увійти через Х', 'Войти через х']) {
  test(`recognizes the X sign-in label ${label}`, () => {
    assert.strictEqual(social.providerFromText(label), 'x');
    assert.deepStrictEqual(social.detect(el('button', { 'aria-label': label }), PAGE), { provider: 'x', score: 1 });
  });
}

// ---- text in every language ------------------------------------------------------------------
const TEXTS = [
  ['Sign in with Google', 'google'],
  ['  Continue   with Facebook ', 'facebook'],
  ['Log in with GitHub', 'github'],
  ['Sign up with Apple', 'apple'],
  ['Login with Microsoft', 'microsoft'],
  ['Mit Google anmelden', 'google'],
  ['Anmelden mit Apple', 'apple'],
  ['Weiter mit Microsoft', 'microsoft'],
  ['Увійти через Google', 'google'],
  ['Продовжити з Facebook', 'facebook'],
  ['Увійти за допомогою Apple', 'apple'],
  ['Войти через GitHub', 'github'],
  ['Войти с помощью Microsoft', 'microsoft'],
  ['Продолжить с Google', 'google'],
  ['with X', 'x'],
  ['with Twitter', 'x'],
  ['via X', 'x'],
  ['  Continue   with X ', 'x'],
  ['Sign in via X', 'x'],
  ['mit X', 'x'],
  ['Mit X anmelden', 'x'],
  ['Weiter mit Twitter', 'x'],
  ['через X', 'x'],
  ['Увійти через X', 'x'],
  ['Продовжити з Twitter', 'x'],
  ['Войти с помощью X', 'x'],
  ['Продолжить через Twitter', 'x'],
];
for (const [text, provider] of TEXTS) {
  assert.strictEqual(social.providerFromText(text), provider, text);
  const button = el('button', {}, [el('span', {}, [text])]);
  assert.strictEqual(social.providerForClickTarget(button.children[0], PAGE), provider, 'button: ' + text);
}
for (const text of ['Sign in', 'Google', 'We use Google Analytics', 'Continue', 'Войти', 'Sign in with email',
  'x'.repeat(130) + ' sign in with Google', 'X', '×', '𝕏', 'Х', 'Twitter', 'Close X', 'Share with X',
  'Share on X', 'Follow us on X', 'mit Xing', 'Sign in with Xero', 'X-ray', 'Sign in without X',
  'Sign in with Xylophone', 'Sign in with X-ray', 'Sign in with TwitterBot', 'Sign in with X_2',
  'увійти через Xя', 'mit XXL anmelden']) {
  assert.strictEqual(social.providerFromText(text), null, text);
}
// A bare provider name counts in an aria-label or title (icon-only buttons), never as body text.
assert.strictEqual(social.providerForClickTarget(el('button', { 'aria-label': 'GitHub' }), PAGE), 'github');
assert.strictEqual(social.providerForClickTarget(el('a', { href: '#', title: 'Apple' }), PAGE), 'apple');
assert.strictEqual(social.providerForClickTarget(el('a', { href: '/about' }, ['Apple']), PAGE), null);
for (const attribute of ['aria-label', 'title']) {
  assert.strictEqual(social.providerForClickTarget(el('button', { [attribute]: 'Twitter' }), PAGE), 'x');
  assert.strictEqual(social.providerForClickTarget(el('button', { [attribute]: 'X' }), PAGE), null);
}
for (const text of ['X', 'Twitter']) {
  assert.strictEqual(social.providerForClickTarget(el('button', {}, [text]), PAGE), null);
}

// ---- OAuth hosts and site paths --------------------------------------------------------------
const HREFS = [
  ['https://accounts.google.com/o/oauth2/v2/auth?client_id=x', 'google'],
  ['https://www.facebook.com/v19.0/dialog/oauth?client_id=1', 'facebook'],
  ['https://facebook.com/dialog/oauth?x=1', 'facebook'],
  ['https://appleid.apple.com/auth/authorize?client_id=x', 'apple'],
  ['https://login.microsoftonline.com/common/oauth2/v2.0/authorize', 'microsoft'],
  ['https://login.live.com/oauth20_authorize.srf', 'microsoft'],
  ['https://login.microsoft.com/common/oauth2/v2.0/authorize', 'microsoft'],
  ['https://github.com/login/oauth/authorize?client_id=x', 'github'],
  ['https://x.com/i/oauth2/authorize?client_id=1', 'x'],
  ['/auth/google?next=/', 'google'],
  ['/auth/google.callback', 'google'],
  ['/users/auth/github', 'github'],
  ['/oauth2/microsoft/start', 'microsoft'],
];
for (const [href, provider] of HREFS) {
  assert.strictEqual(social.providerFromHref(href, PAGE), provider, href);
  assert.strictEqual(social.providerForClickTarget(el('a', { href }, [el('img', { alt: '' })]).children[0], PAGE), provider, 'link: ' + href);
}
for (const href of ['https://www.facebook.com/somepage', 'https://github.com/octo', 'http://accounts.google.com.evil.example/',
  'https://evil.example/accounts.google.com', 'javascript:void(0)', 'https://google.com/', '/googleplex']) {
  assert.strictEqual(social.providerFromHref(href, PAGE), null, href);
}
// A submit button names the form's target.
const form = el('form', { action: 'https://github.com/login/oauth/authorize' }, [el('button', { type: 'submit' }, ['Go'])]);
assert.strictEqual(social.providerForClickTarget(form.children[0], PAGE), 'github');

for (const [attrs, provider] of [
  [{ href: 'https://x.com/acme', 'aria-label': 'Twitter' }, 'x'],
  [{ href: 'https://www.x.com/acme', 'aria-label': 'Twitter' }, 'x'],
  [{ href: 'https://www.twitter.com/acme', 'aria-label': 'Twitter' }, 'x'],
  [{ href: 'https://mobile.twitter.com/acme', 'aria-label': 'Twitter' }, 'x'],
  [{ href: 'https://twitter.com/intent/tweet', title: 'Twitter' }, 'x'],
  [{ href: 'https://github.com/acme', 'aria-label': 'GitHub' }, 'github'],
  [{ href: 'https://www.facebook.com/acme', 'aria-label': 'Facebook' }, 'facebook'],
  [{ href: 'https://m.facebook.com/acme', 'aria-label': 'Facebook' }, 'facebook'],
  [{ href: 'https://profile.live.com./acme', 'aria-label': 'Microsoft' }, 'microsoft'],
  [{ href: 'https://profile.microsoftonline.com/acme', 'aria-label': 'Microsoft' }, 'microsoft'],
  [{ href: 'https://x.com/acme', 'data-provider': 'twitter' }, 'x'],
]) {
  test(`ignores ${attrs.href} with ${attrs['data-provider'] ? 'a marker' : 'a provider label'}`, () => {
    const link = el('a', attrs);
    assert.strictEqual(social.detect(link, PAGE), null);
    assert.deepStrictEqual(social.findProviderButtons(el('body', {}, [link]), provider, null, PAGE), []);
  });
}

test('keeps same-origin links and non-provider domains eligible for label detection', () => {
  const sameOrigin = el('a', { href: 'https://github.com/acme', 'aria-label': 'GitHub' });
  assert.deepStrictEqual(social.detect(sameOrigin, 'https://github.com/login'), { provider: 'github', score: 1 });
  const otherDomain = el('a', { href: 'https://not-twitter.com/start', 'aria-label': 'Twitter' });
  assert.deepStrictEqual(social.detect(otherDomain, PAGE), { provider: 'x', score: 1 });
});

test('ignores a labeled control inside a provider profile link', () => {
  const icon = el('span', { 'data-provider': 'twitter' });
  const footer = el('footer', {}, [el('a', { href: 'https://x.com/acme' }, [icon])]);
  assert.strictEqual(social.detect(icon, PAGE), null);
  assert.strictEqual(social.providerForClickTarget(icon, PAGE), null);
  assert.deepStrictEqual(social.findProviderButtons(footer, 'x', null, PAGE), []);
});

test('ignores provider profile links over http as well as https', () => {
  const twitter = el('a', { href: 'http://x.com/acme', 'aria-label': 'Twitter' });
  assert.strictEqual(social.detect(twitter, PAGE), null);
  assert.strictEqual(social.providerForClickTarget(twitter, PAGE), null);
  const icon = el('span', { 'data-provider': 'github' });
  el('a', { href: 'http://github.com/acme' }, [icon]);
  assert.strictEqual(social.detect(icon, PAGE), null);
  assert.strictEqual(social.providerFromHref('http://accounts.google.com/o/oauth2/auth', PAGE), null,
    'OAuth targets stay https only');
});

test('ignores sign-in text on controls that submit to a provider profile', () => {
  const submit = el('button', { 'aria-label': 'Sign in with X' });
  el('form', { action: 'https://x.com/acme' }, [submit]);
  assert.strictEqual(social.detect(submit, PAGE), null);
  assert.strictEqual(social.detect(el('button', { formaction: 'https://x.com/acme' }, ['Sign in with X']), PAGE), null);
});

test('keeps OAuth links and site-local sign-in controls eligible for highlighting', () => {
  const oauth = el('a', { href: 'https://x.com/i/oauth2/authorize', title: 'Twitter' });
  const signIn = el('button', { 'aria-label': 'Sign in with X' });
  const sameSite = el('a', { href: '/start', title: 'Twitter' });
  assert.deepStrictEqual(social.findProviderButtons(el('body', {}, [signIn, oauth, sameSite]), 'x', null, PAGE),
    [oauth, signIn, sameSite]);
});

// ---- SDK markers -----------------------------------------------------------------------------
const gsi = el('div', { class: 'g_id_signin', 'data-type': 'standard' }, [el('div', { role: 'button' }, ['Weiter'])]);
assert.strictEqual(social.providerForClickTarget(gsi.children[0], PAGE), 'google', 'g_id_signin container');
assert.strictEqual(social.providerForClickTarget(el('div', { class: 'fb-login-button' }), PAGE), 'facebook');
assert.strictEqual(social.providerForClickTarget(el('div', { id: 'appleid-signin', 'data-color': 'black' }), PAGE), 'apple');
assert.strictEqual(social.providerForClickTarget(el('button', { 'data-provider': 'microsoft' }, ['Work account']), PAGE), 'microsoft');
assert.strictEqual(social.providerForClickTarget(el('button', { 'data-provider': 'GitHub' }), PAGE), 'github');
assert.strictEqual(social.providerForClickTarget(el('div', {}, ['Sign in with Google'])), null, 'not clickable');
for (const declared of ['x', 'twitter']) {
  assert.deepStrictEqual(social.detect(el('button', { 'data-provider': declared }), PAGE), { provider: 'x', score: 3 });
}
for (const declared of ['example', 'x-login', 'twitterish']) {
  assert.strictEqual(social.detect(el('button', { 'data-provider': declared }), PAGE), null, declared);
}
assert.strictEqual(social.isProvider('x'), true);
assert.strictEqual(social.PROVIDER_NAMES.x, 'X');
assert.deepStrictEqual(social.PROVIDER_COLORS, {
  google: '#4285f4', facebook: '#1877f2', apple: '#1d1d1f', microsoft: '#00a4ef', github: '#24292f', x: '#000000'
});

// ---- trusted-click-only recording ------------------------------------------------------------
const google = el('button', {}, ['Continue with Google']);
assert.deepStrictEqual(social.recordMessageForClick(click(google), { pageUrl: PAGE }), {
  type: 'recordSocialSignIn', pageUrl: PAGE, provider: 'google', source: 'click'
});
const xButton = el('button', { 'data-provider': 'twitter' }, ['Sign in with X']);
assert.deepStrictEqual(social.recordMessageForClick(click(xButton), { pageUrl: PAGE }), {
  type: 'recordSocialSignIn', pageUrl: PAGE, provider: 'x', source: 'click'
});
assert.strictEqual(social.recordMessageForClick(click(xButton, false), { pageUrl: PAGE }), null);
assert.strictEqual(social.recordMessageForClick(click(google, false), { pageUrl: PAGE }), null, 'a script click() never records');
assert.strictEqual(social.recordMessageForClick({ target: google }, { pageUrl: PAGE }), null, 'isTrusted must be exactly true');
assert.strictEqual(social.recordMessageForClick(click(google), { pageUrl: 'http://shop.example/login' }), null, 'https only');
assert.strictEqual(social.recordMessageForClick(click(google), { pageUrl: PAGE, enabled: false }), null, 'setting off');
assert.strictEqual(social.recordMessageForClick(click(el('button', {}, ['Sign in'])), { pageUrl: PAGE }), null);

// Google's rendered button is a cross-origin iframe: the window blur, a live activation and a
// trusted pointer over the provider's own frame right before it.
const frame = el('iframe', { src: 'https://accounts.google.com/gsi/button?theme=outline' });
frame.getBoundingClientRect = () => ({ left: 100, top: 200, width: 240, height: 40 });
const doc = { activeElement: frame };
const active = { userActivation: { isActive: true } };
const NOW = 1_800_000_000_000;
// The last pointermove the page saw sits on the frame's edge as the pointer entered it.
const near = { x: 99, y: 210, at: NOW - 400 };
const frameContext = (extra) => ({ pageUrl: PAGE, pointer: near, now: NOW, ...extra });
assert.deepStrictEqual(social.recordMessageForFrameFocus({ isTrusted: true }, frameContext(), doc, active), {
  type: 'recordSocialSignIn', pageUrl: PAGE, provider: 'google', source: 'frame'
});
assert.strictEqual(social.recordMessageForFrameFocus({ isTrusted: true }, frameContext(), doc, { userActivation: { isActive: false } }), null);
assert.strictEqual(social.recordMessageForFrameFocus({ isTrusted: true }, frameContext(), doc, {}), null, 'no API: fail closed');
assert.strictEqual(social.recordMessageForFrameFocus({ isTrusted: false }, frameContext(), doc, active), null);
assert.strictEqual(social.recordMessageForFrameFocus({ isTrusted: true }, frameContext({ enabled: false }), doc, active), null);
// Rule: only frames served by a provider's own sign-in host count; a site path never does.
for (const src of ['https://ads.example/', 'https://shop.example/auth/google', 'http://accounts.google.com/gsi/button',
  'https://accounts.google.com.evil.example/', 'https://www.facebook.com.evil.example/plugins/login_button']) {
  const other = el('iframe', { src });
  other.getBoundingClientRect = frame.getBoundingClientRect;
  assert.strictEqual(social.recordMessageForFrameFocus({ isTrusted: true }, frameContext(), { activeElement: other }, active), null, src);
}
assert.deepStrictEqual(['https://appleid.apple.com/x', 'https://www.facebook.com/v18.0/plugins/login_button.php',
  'https://login.microsoftonline.com/common', 'https://login.live.com/', 'https://github.com/login/oauth/x']
  .map((src) => social.providerFromFrameSrc(src)), ['apple', 'facebook', 'microsoft', 'microsoft', 'github']);
// Rule: no pointer, a pointer elsewhere on the page, or one older than 1500 ms never records
// (focus moved into the frame by script alone).
for (const pointer of [
  null,
  { x: 20, y: 20, at: NOW - 100 },
  { x: 99, y: 210, at: NOW - social.FRAME_POINTER_WINDOW_MS - 1 },
  { x: 99, y: 210, at: NOW + 5 },
  { x: 100 - social.FRAME_POINTER_SLOP_PX - 1, y: 210, at: NOW - 100 },
  { x: 200, y: 200 + 40 + social.FRAME_POINTER_SLOP_PX + 1, at: NOW - 100 },
  { x: NaN, y: 210, at: NOW - 100 },
]) {
  assert.strictEqual(social.recordMessageForFrameFocus({ isTrusted: true }, frameContext({ pointer }), doc, active), null, JSON.stringify(pointer));
}
assert.ok(social.recordMessageForFrameFocus({ isTrusted: true },
  frameContext({ pointer: { x: 220, y: 220, at: NOW - social.FRAME_POINTER_WINDOW_MS } }), doc, active), 'inside, at the limit');
// A frame with no box (hidden) never records.
const flat = el('iframe', { src: 'https://accounts.google.com/gsi/button' });
flat.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
assert.strictEqual(social.recordMessageForFrameFocus({ isTrusted: true },
  frameContext({ pointer: { x: 0, y: 0, at: NOW } }), { activeElement: flat }, active), null);

// ---- highlight selection ---------------------------------------------------------------------
const textOnly = el('button', {}, ['Sign in with GitHub']);
const linked = el('a', { href: 'https://github.com/login/oauth/authorize?x' }, ['GitHub']);
const hidden = el('a', { href: '/auth/github', 'data-hidden': '1' });
const marker = el('div', { 'data-provider': 'github' }, [el('button', {}, ['Continue with GitHub'])]);
const other = el('button', {}, ['Continue with Google']);
const root = el('body', {}, [textOnly, other, hidden, linked, marker]);
const visible = (node) => node.getAttribute('data-hidden') === null;
assert.deepStrictEqual(
  social.findProviderButtons(root, 'github', visible, PAGE),
  [marker, linked, textOnly],
  'marker first, then link, then text; hidden ones and the button inside a marker are left out'
);
assert.deepStrictEqual(social.findProviderButtons(root, 'apple', visible, PAGE), []);
assert.deepStrictEqual(social.findProviderButtons(root, 'mastodon', visible, PAGE), []);
assert.deepStrictEqual(social.findProviderButtons(el('body', {}, [frame]), 'google', null, PAGE), [frame]);

assert.deepStrictEqual(
  social.highlightBox({ left: 10, top: 20, width: 100, height: 40 }, 0, 500),
  { left: 6, top: 516, width: 108, height: 48 }
);

// The overlay is a pointer-events-free host with the ring colour and the badge text.
const made = [];
const fakeDoc = {
  createElement(tag) {
    const node = {
      tag, style: { cssText: '' }, attributes: {}, children: [], textContent: '',
      setAttribute(name, value) { this.attributes[name] = value; },
      appendChild(child) { this.children.push(child); return child; },
      attachShadow(options) { this.shadowMode = options.mode; return this; },
    };
    made.push(node);
    return node;
  }
};
const overlay = social.buildHighlight(fakeDoc, 'Last time you signed in with Google');
assert.match(overlay.host.style.cssText, /pointer-events:none/);
assert.match(overlay.host.style.cssText, /position:absolute/);
assert.strictEqual(overlay.host.shadowMode, 'closed');
assert.match(overlay.ring.style.cssText, /border:2px solid #73b359/);
assert.match(overlay.ring.style.cssText, /border-radius:8px/);
assert.strictEqual(overlay.badge.textContent, 'Last time you signed in with Google');
social.placeHighlight(overlay.host, { left: 10, top: 20, width: 100, height: 40 }, 0, 0);
assert.deepStrictEqual(
  [overlay.host.style.left, overlay.host.style.top, overlay.host.style.width, overlay.host.style.height],
  ['6px', '16px', '108px', '48px']
);

// ---- the confirmation queue -------------------------------------------------------------------
const T0 = 1_800_000_000_000;
const observed = (provider) => ({ provider, firstSeen: T0 - 2000, lastSeen: T0 - 1000 });
let queue = social.addPending({}, 7, 'https://shop.example/login?a=1', observed('google'), T0);
queue = social.addPending(queue, 7, 'https://shop.example/other', observed('apple'), T0 + 1000);
queue = social.addPending(queue, 8, 'https://shop.example/login', observed('github'), T0 + 2000, 'login-id');
assert.deepStrictEqual(Object.keys(queue).sort(), ['7|https://shop.example', '8|https://shop.example']);
assert.strictEqual(queue['7|https://shop.example'].observation.provider, 'apple', 'the latest confirmation for the tab and origin wins');
assert.strictEqual(queue['8|https://shop.example'].entryId, 'login-id');
assert.deepStrictEqual(social.addPending({}, 7, 'http://shop.example/', observed('google'), T0), {}, 'https only');
assert.deepStrictEqual(social.addPending({}, 7, 'https://shop.example/', observed('myspace'), T0), {});
const TEN_MINUTES = 10 * 60 * 1000;
// Records stored at T0 + 1000 and T0 + 2000: one just past ten minutes, one just short of it.
assert.deepStrictEqual(
  Object.keys(social.prunePending(queue, T0 + 1000 + TEN_MINUTES + 1)),
  ['8|https://shop.example'],
  'records expire after ten minutes'
);
assert.deepStrictEqual(
  Object.keys(social.prunePending(queue, T0 + 2000 + TEN_MINUTES - 1)),
  ['8|https://shop.example'],
  'a record just short of ten minutes is kept'
);
assert.deepStrictEqual(social.prunePending(queue, T0 + 2000 + TEN_MINUTES), {}, 'at ten minutes every record expired');
assert.deepStrictEqual(social.prunePending({ x: { pageUrl: PAGE, observation: observed('google'), at: T0 + 5 } }, T0),
  {}, 'a future time is malformed');
assert.deepStrictEqual(social.prunePending({ x: { pageUrl: PAGE, provider: 'google', source: 'confirm', at: T0 } }, T0),
  {}, 'old records do not carry authorization');
assert.deepStrictEqual(social.prunePending('nope', T0), {});

// ---- what a page may learn: only a method recorded on its own exact host ----------------------
{
  const s = social;
  const reply = (extra) => ({ type: 'socialSignIn', enabled: true, provider: 'github', ...extra });
  assert.deepEqual(s.responseForPage(reply({ host: 'a.example' }), 'https://A.example/x'),
    { type: 'socialSignIn', enabled: true, provider: 'github', host: 'a.example' });
  for (const [response, url] of [
    [reply({ host: 'b.a.example' }), 'https://a.example/'],
    [reply({ host: 'a.example' }), 'https://b.a.example/'],
    [reply({ host: 'a.example' }), 'http://a.example/'],
    [reply({}), 'https://a.example/'],
    [reply({ host: 'a.example', provider: 'mastodon' }), 'https://a.example/'],
  ]) assert.deepEqual(s.responseForPage(response, url), { type: 'socialSignIn', enabled: true });
  assert.deepEqual(s.responseForPage({ type: 'socialSignIn', enabled: false, provider: 'github', host: 'a.example' }, 'https://a.example/'),
    { type: 'socialSignIn', enabled: false });
  assert.deepEqual(s.responseForPage({ type: 'locked' }, 'https://a.example/'), { type: 'locked' });
}

console.log('socialSignIn.test.js: detection, recording, highlight and queue OK');
