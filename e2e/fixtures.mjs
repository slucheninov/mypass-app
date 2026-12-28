import { createServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const field = (id, label, attributes = '') =>
  `<label>${label}<input id="${id}" ${attributes}></label>`;
const select = (id, label, token, value, text = value) =>
  `<label>${label}<select id="${id}" autocomplete="${token}"><option value="">Choose</option><option value="${value}">${text}</option></select></label>`;
const form = (fields, button = 'Sign in', action = '') =>
  `<form method="post" action="${action}">${fields}<button>${button}</button></form>`;

const username = field('user', 'Username', 'autocomplete="username"');
const password = field('pass', 'Password', 'type="password" autocomplete="current-password"');
const login = username + password;
const plain = field('user', 'Username', 'name="username" type="text"') + field('pass', 'Password', 'name="password" type="password"');
const signup = field('user', 'Email', 'type="email" autocomplete="email"')
  + field('new', 'New password', 'type="password" autocomplete="new-password"')
  + field('confirm', 'Confirm password', 'type="password" autocomplete="new-password"');
const otp = field('otp', 'Verification code', 'inputmode="numeric" autocomplete="one-time-code" maxlength="6"');
const cvc = field('cvc', 'Security code (CVC)', 'autocomplete="cc-csc" inputmode="numeric" maxlength="3"');
const postcode = field('zip', 'Postal code', 'autocomplete="postal-code" maxlength="6"');
const cardNumber = field('pan', 'Card number', 'autocomplete="cc-number" inputmode="numeric"');
const cardHolder = field('holder', 'Name on card', 'autocomplete="cc-name"');
const cardExpiry = field('expiry', 'Expiry MM/YY', 'autocomplete="cc-exp" placeholder="MM/YY"');
const card = form(cardNumber + cardHolder + cardExpiry + cvc, 'Pay now', '/done');
const boxes = (id, count, limit, attributes = '') => '<div class="split">'
  + Array.from({ length: count }, (_, i) => `<input id="${id}${i}" maxlength="${limit(i)}" inputmode="numeric" ${attributes}>`).join('') + '</div>';
const single = () => 1;
const codeBoxes = '<p>Enter the 6-digit code from your authenticator app</p>' + boxes('digit', 6, single);

// Six boxes as common code widgets build them.
function codeWidget(kind) {
  const markup = '<p>Enter your one-time code</p><div class="split" id="boxes"></div>';
  return html(`Code widget: ${kind}`, form(markup, 'Verify'), `
    const kind = ${JSON.stringify(kind)};
    const host = document.querySelector('#boxes');
    const code = Array(6).fill('');
    window.events = [];
    function render(focus) {
      host.innerHTML = code.map((_, i) => '<input id="digit' + i + '" inputmode="numeric" '
        + (i === 0 && kind === 'paste' ? 'autocomplete="one-time-code"' : 'maxlength="1"') + '>').join('');
      host.querySelectorAll('input').forEach((node, i) => { node.value = code[i]; });
      if (focus !== undefined) host.children[focus]?.focus();
    }
    render();
    host.addEventListener('input', (event) => {
      const index = Array.from(host.children).indexOf(event.target);
      window.events.push(index);
      const typed = event.target.value.replace(/\\D/g, '');
      if (kind === 'paste' && typed.length > 1) Array.from(typed).slice(0, 6).forEach((digit, i) => { code[index + i] = digit; });
      else code[index] = typed.slice(-1);
      if (kind === 'rerender') render(Math.min(index + 1, 5));
      else {
        host.querySelectorAll('input').forEach((node, i) => { node.value = code[i]; });
        host.children[index + 1]?.focus();
      }
    });
  `);
}

const countries = { US: 'United States', name: 'United States' };

function identity(lang, countryValue = 'US', fullStreet = false, section = '', tokens = lang === 'en') {
  const names = {
    en: ['First name', 'Last name', 'Full name', 'Company', 'Street address', 'Address line 2', 'City', 'State', 'Postal code', 'Country', 'Phone', 'Email', 'Date of birth'],
    uk: ['\u0406\u043c\u2019\u044f', '\u041f\u0440\u0456\u0437\u0432\u0438\u0449\u0435', '\u041f\u043e\u0432\u043d\u0435 \u0456\u043c\u2019\u044f', '\u041a\u043e\u043c\u043f\u0430\u043d\u0456\u044f', '\u0410\u0434\u0440\u0435\u0441\u0430', 'Address line 2', '\u041c\u0456\u0441\u0442\u043e', 'State', '\u0406\u043d\u0434\u0435\u043a\u0441', '\u041a\u0440\u0430\u0457\u043d\u0430', '\u0422\u0435\u043b\u0435\u0444\u043e\u043d', 'Email', '\u0414\u0430\u0442\u0430 \u043d\u0430\u0440\u043e\u0434\u0436\u0435\u043d\u043d\u044f'],
    ru: ['\u0418\u043c\u044f', '\u0424\u0430\u043c\u0438\u043b\u0438\u044f', '\u041f\u043e\u043b\u043d\u043e\u0435 \u0438\u043c\u044f', '\u041a\u043e\u043c\u043f\u0430\u043d\u0438\u044f', '\u0410\u0434\u0440\u0435\u0441', 'Address line 2', '\u0413\u043e\u0440\u043e\u0434', 'State', '\u0418\u043d\u0434\u0435\u043a\u0441', '\u0421\u0442\u0440\u0430\u043d\u0430', '\u0422\u0435\u043b\u0435\u0444\u043e\u043d', 'Email', '\u0414\u0430\u0442\u0430 \u0440\u043e\u0436\u0434\u0435\u043d\u0438\u044f'],
    de: ['Vorname', 'Nachname', 'Vollständiger Name', 'Firma', 'Straße', 'Adresszeile 2', 'Ort', 'Bundesland', 'Postleitzahl', 'Land', 'Telefon', 'E-Mail', 'Geburtsdatum'],
  }[lang];
  const token = (value) => tokens ? (section ? `${section} ${value}` : value) : '';
  const id = (value) => section ? `${section}-${value}` : value;
  const input = (key, index, ac, extras = '') =>
    field(id(key), names[index], `autocomplete="${token(ac)}" ${extras}`);
  const address = fullStreet
    ? `<label>${names[4]}<textarea id="${id('line1')}" rows="2" autocomplete="${token('street-address')}"></textarea></label>`
    : input('line1', 4, 'address-line1') + input('line2', 5, 'address-line2');
  return input('given', 0, 'given-name') + input('family', 1, 'family-name')
    + input('full', 2, 'name') + input('org', 3, 'organization') + address
    + input('city', 6, 'address-level2')
    + select(id('region'), names[7], token('address-level1'), 'CA', 'California')
    + input('zip', 8, 'postal-code')
    + select(id('country'), names[9], token('country'), countryValue === 'name' ? countries.name : 'US', countries.US)
    + input('phone', 10, 'tel', 'type="tel"') + input('email', 11, 'email', 'type="email"')
    + input('birthday', 12, 'bday', 'type="date"');
}

function html(title, body, script = '', lang = 'en') {
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><title>${title}</title>
  <style>
    body { font: 16px system-ui; margin: 30px; color: #172635; background: #f5f7fb }
    main { background: white; max-width: 720px; padding: 18px 26px; border: 1px solid #c5cfdf }
    label { display: block; margin: 5px 0 }
    input, select, textarea { display: block; font: inherit; width: 310px; padding: 4px 8px; box-sizing: border-box }
    button { font: inherit; margin: 8px 0 } iframe { width: 580px; height: 410px; border: 1px solid #9aacc2 }
    .split { display: flex; gap: 8px } .split input { width: 80px }
    fieldset { display: inline-block; vertical-align: top; width: 310px }
  </style>
  <main><h1>${title}</h1>${body}</main>
  ${script ? `<script>${script}</script>` : ''}</html>`;
}

function passkeyPage() {
  return html('Passkey lab',
    username.replace('autocomplete="username"', 'autocomplete="username webauthn"')
      + '<button id="create">Create passkey</button><button id="get">Use passkey</button>'
      + '<button id="conditional">Start conditional request</button><output id="result"></output>', `
    let counter = 0;
    async function ceremony(create, conditional) {
      const out = document.querySelector('#result');
      out.value = 'pending';
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const uv = new URLSearchParams(location.search).get('uv') || 'preferred';
      try {
        const c = create
          ? await navigator.credentials.create({publicKey: {
              challenge, rp: {id: location.hostname, name: 'Local lab'},
              user: {id: Uint8Array.of(++counter, crypto.getRandomValues(new Uint8Array(1))[0]),
                name: document.querySelector('#user').value || 'alice', displayName: 'Lab account'},
              pubKeyCredParams: [{type: 'public-key', alg: -7}],
              authenticatorSelection: {residentKey: 'required', userVerification: uv}, timeout: 8000
            }})
          : await navigator.credentials.get({mediation: conditional ? 'conditional' : 'optional', publicKey: {
              challenge, rpId: location.hostname, userVerification: uv, timeout: 8000
            }});
        const client = JSON.parse(new TextDecoder().decode(c.response.clientDataJSON));
        const sentChallenge = btoa(String.fromCharCode(...challenge)).replace(/=/g, '').replace(/\\+/g, '-').replace(/\\//g, '_');
        const authData = create ? c.response.getAuthenticatorData() : c.response.authenticatorData;
        const flags = new Uint8Array(authData)[32];
        const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
        window.credentialProof = create ? { publicKey: encode(c.response.getPublicKey()) } : {
          authData: encode(c.response.authenticatorData), clientData: encode(c.response.clientDataJSON),
          signature: encode(c.response.signature)
        };
        out.value = JSON.stringify({id: c.id, type: client.type, origin: client.origin,
          challenge: client.challenge === sentChallenge, up: !!(flags & 1), uv: !!(flags & 4)});
      } catch (e) { out.value = e.name + ': ' + e.message; }
    }
    document.querySelector('#create').onclick = () => ceremony(true, false);
    document.querySelector('#get').onclick = () => ceremony(false, false);
    document.querySelector('#conditional').onclick = () => ceremony(false, true);
    `);
}

function fixture({ pathname, searchParams, hostname }) {
  switch (pathname) {
    case '/plain': return html('Plain login', form(plain, 'Sign in', '/done'));
    case '/localized-login': return html('Localized login', form(field('identifier', 'Benutzername', 'type="text"') + password));
    case '/unhinted-login': return html('Unhinted login', form(field('identifier', 'Account', 'type="text"') + password));
    case '/mislabeled-login': return html('Mislabeled login', form(login.replace('current-password', 'new-password')));
    case '/two-masked-login': return html('Two masked fields', form(login.replace(' autocomplete="current-password"', '') + field('word', 'Memorable word', 'type="password"')));
    case '/split-shadow-login': return html('Split shadow login', '<section><div id="a"></div><div id="b"></div></section>', `
      for (const [id, markup] of [['a', ${JSON.stringify(username)}], ['b', ${JSON.stringify(password)}]]) {
        document.querySelector('#' + id).attachShadow({mode:'open'}).innerHTML = '<style>input{width:12em;height:32px}</style>' + markup;
      }`);
    case '/login-landing-sibling': return html('Sibling login', form(login), `
      document.querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        location.href = 'https://app.example.test:8443/done';
      });`);
    case '/login-landing-slow': return html('Slow login', form(login), `
      document.querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        setTimeout(() => location.href = '/done', 1600);
      });`);
    case '/tokens': return html('Autocomplete login', form(login));
    case '/tokens-get': return html('Autocomplete login with toolbar fill', form(login).replace('method="post"', 'method="get"'));
    case '/two-login-forms': return html('Two login forms', form(login)
      + form(login.replaceAll('id="', 'id="other-')));
    case '/replace-login-companion': return html('Replace password on username write', form(login), `
      document.querySelector('#user').addEventListener('input', () => {
        const original = document.querySelector('#pass');
        const replacement = original.cloneNode();
        replacement.autocomplete = 'new-password';
        original.replaceWith(replacement);
      });
    `);
    case '/repeated-login':
    case '/rejected-login':
    case '/change-inline':
    case '/change-no-user':
    case '/revealed-login':
    case '/still-login':
    case '/localized-save':
    case '/save-inline': {
      const change = pathname.startsWith('/change-');
      const capture = (pathname === '/change-no-user' ? password : pathname === '/localized-save'
        ? field('identifier', 'Benutzername', 'type="text"') + password : login)
        + (change ? signup.slice(signup.indexOf('<label>New password')) : '');
      // The repeated case uses a real user click outside the form. The site tries requestSubmit
      // twice with live activation, but neither submit came from a sign-in control.
      const retry = '<button type="button" id="retry">Sign in</button>';
      return html('Login captured in the same document', form(capture, pathname === '/repeated-login' ? 'Continue' : 'Sign in')
        + (pathname === '/repeated-login' ? retry : '')
        + (pathname === '/revealed-login' ? '<button id="reveal">Show password</button>' : '')
        + '<output id="submitted" role="alert" hidden></output>', `
        const form = document.querySelector('form');
        document.querySelector('#reveal')?.addEventListener('click', () => document.querySelector('#pass').type = 'text');
        document.querySelector('#retry')?.addEventListener('click', () => {
          form.requestSubmit();
          form.requestSubmit();
        });
        form.addEventListener('submit', event => {
          event.preventDefault();
          const result = document.querySelector('#submitted');
          const rejected = ${pathname === '/rejected-login'};
          result.textContent = rejected ? 'Incorrect username or password' : 'Local form received';
          result.hidden = false;
          if (rejected) document.querySelector('#pass').setAttribute('aria-invalid', 'true');
          if (!rejected && !${pathname === '/still-login'}) form.hidden = true;
        });`);
    }
    case '/steps-inline': return html('Two steps', field('user', 'Username', 'autocomplete="username"')
      + '<button id="next">Next</button>', `
      document.querySelector('#next').onclick = () => {
        document.querySelector('#user').closest('label').hidden = true;
        document.querySelector('#next').hidden = true;
        document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(form(password))});
      };
    `);
    case '/steps-user': return html('Username first', form(username, 'Next', '/steps-password'));
    case '/steps-password': return html('Password second', form(password));
    case '/late': return html('Late login', '<button id="insert">Render login</button>',
      `document.querySelector('#insert').onclick = () => setTimeout(() => {
        document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(form(login))});
      }, 100);`);
    case '/controlled': return html('Controlled login', form(login) + '<button id="render" type="button">Re-render</button>', `
      const state = {};
      window.events = [];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      for (const id of ['user', 'pass']) {
        const node = document.getElementById(id);
        state[id] = node.value;
        // A framework's own value setter tracks direct writes. Only a native setter followed
        // by input makes the DOM differ from the tracked value and updates component state.
        let tracked = node.value;
        Object.defineProperty(node, 'value', {
          get: Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').get,
          set(value) { tracked = String(value); setter.call(this, value); }
        });
        node.addEventListener('input', () => {
          window.events.push(id + ':input');
          if (tracked !== node.value) state[id] = tracked = node.value;
        });
        node.addEventListener('change', () => window.events.push(id + ':change'));
      }
      document.querySelector('#render').onclick = () => {
        for (const id of ['user', 'pass']) document.getElementById(id).value = state[id];
      };
    `);
    case '/loose': return html('Formless login', `<section>${login}<button>Sign in</button></section>`);
    case '/shadow': return html('Open shadow login', '<div id="shadow"></div><button id="insert-shadow">Add a nested login</button>', `
      const root = document.querySelector('#shadow').attachShadow({mode:'open'});
      const layout = '<style>input{display:block;width:310px;height:32px}label{display:block;margin:10px}</style>';
      root.innerHTML = layout + ${JSON.stringify(form(login))};
      document.querySelector('#insert-shadow').onclick = () => {
        const host = document.createElement('div');
        root.appendChild(host);
        setTimeout(() => {
          host.attachShadow({mode:'open'}).innerHTML = layout + ${JSON.stringify(form(login.replaceAll('id="', 'id="late-')))};
        }, 20);
      };
    `);
    case '/frame': return html('Same-origin iframe', '<iframe title="Local login" src="/tokens"></iframe>');
    case '/change': return html('Change password', form(username + password + signup.slice(signup.indexOf('<label>New password')), 'Change password', '/done'));
    case '/signup': return html('Create an account', form(signup, 'Create account', '/done'));
    case '/otp-label': return html('Verification', form(field('otp', 'Authentication code', 'name="otp" maxlength="6" inputmode="numeric"')));
    case '/otp-token': return html('Verification', form(otp));
    case '/otp-split': return html('Verification', form('<div class="split">' + Array.from({length: 6}, (_, i) =>
      field(`digit${i}`, `Digit ${i + 1}`, `name="otp${i}" maxlength="1" inputmode="numeric" ${i === 0 ? 'autocomplete="one-time-code"' : ''}`)
    ).join('') + '</div>', 'Verify'));
    case '/otp-widget': return codeWidget(searchParams.get('kind'));
    case '/otp-next': return html('Sign in before verification', form(login, 'Continue', searchParams.get('to') || '/otp-token'));
    case '/otp-boxes': return html('Verification', form(codeBoxes, 'Verify'));
    case '/otp-shadow': return html('Verification in an open shadow root', '<div id="shadow"></div>', `
      document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(
        '<style>input{width:' + (searchParams.has('narrow') ? '3em' : '5em') + ';height:32px;margin:6px}</style>'
          + form(boxes('digit', 6, single, 'aria-describedby="otp-help"'), 'Verify')
          + '<p id="otp-help">Enter the code from your authenticator app</p>')};`);
    case '/otp-in-frames': return html('Verification in two frames',
      '<iframe title="Login frame" src="/otp-next?to=/otp-token"></iframe>'
      + '<iframe title="Other frame" src="/otp-token"></iframe>');
    case '/otp-same-page': return html('Sign in in one document', `<div id="first">${form(login, 'Continue')}</div><div id="second" hidden>${form(otp, 'Verify')}</div>`,
      `document.querySelector('form').addEventListener('submit', (event) => {
        event.preventDefault();
        document.querySelector('#first').hidden = true;
        document.querySelector('#second').hidden = false;
      });`);
    case '/otp-decoys': return html('Verification among other fields', form(
      field('backup', 'Backup code', 'name="backup_code" maxlength="8"') + field('promo', 'Promo code', 'name="promo"')
      + field('zip', 'Postal code', 'name="zip" maxlength="6"') + `<fieldset><legend>PIN</legend>${boxes('pin', 4, single)}</fieldset>`
      + (searchParams.has('real') ? otp : ''), 'Continue'));
    case '/otp-sms': return html('Text message', form('<p>We sent a code by SMS to +1 *** 0123</p>' + otp, 'Verify'));
    case '/otp-offscreen': return html('Verification', form(`<div style="position:absolute;left:-9999px">${otp}</div>`, 'Verify'));
    case '/otp-negative': return html('Payment verification', form(login + otp + cvc + postcode, 'Continue'));
    case '/card': return html('Checkout', card);
    case '/card-select': {
      const month = searchParams.get('month');
      const year = searchParams.get('year');
      return html('Checkout with expiry selects', form(cardNumber + cardHolder
        + select('month', 'Expiry month', 'cc-exp-month', month, month === 'jan' ? 'January' : month)
        + select('year', 'Expiry year', 'cc-exp-year', year) + cvc, 'Pay now', '/done'));
    }
    case '/card-split': {
      const checkout = form('<div class="split">' + Array.from({length: 4}, (_, i) =>
        field(`pan${i}`, `Card number ${i + 1}`, 'autocomplete="cc-number" maxlength="4" inputmode="numeric"')
      ).join('') + '</div>' + cardExpiry + cvc, 'Pay now', '/done');
      if (!searchParams.has('shadow')) return html('Checkout with split number', checkout);
      return html('Checkout in an open shadow root', '<div id="shadow"></div>', `
        document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(
          '<style>input{width:7em;height:32px;margin:6px}</style>' + checkout)};`);
    }
    case '/card-amex': return html('Checkout with a 4-6-5 number', form('<p>Card number</p>'
      + boxes('pan', 3, (i) => [4, 6, 5][i], 'aria-label="Card number"') + cardExpiry + cvc, 'Pay now', '/done'));
    case '/card-duplicate': return html('Two whole card numbers', form(cardNumber
      + field('pan2', 'Card number', 'autocomplete="cc-number" inputmode="numeric"') + cardExpiry + cvc, 'Pay now', '/done'));
    case '/card-gift': return html('Checkout with a gift card', form(field('gift', 'Gift card number', 'name="giftCardNumber" inputmode="numeric"')
      + field('loyalty', 'Loyalty card number', 'name="loyaltyCardNumber" inputmode="numeric"')
      + field('pan', 'Card number', 'name="cardNumber" inputmode="numeric"') + cardHolder + cardExpiry + cvc, 'Pay now', '/done'));
    case '/card-mask': return html('Checkout with input masks', card, `
      document.querySelector('#pan').oninput = (e) => {
        e.target.value = (e.target.value.replace(/\\D/g,'').match(/.{1,4}/g) || []).join(' ');
      };
      document.querySelector('#expiry').oninput = (e) => {
        e.target.value = e.target.value.replace(/\\D/g, '').replace(/^(..)(.+)/, '$1 / $2');
      };
    `);
    case '/card-frame': return html('Embedded checkout',
      '<iframe title="Local payment frame" width="520" height="420" src="https://processor.test:8443/card"></iframe>');
    case '/card-frame-nested': return html('Payment frame of another merchant',
      '<iframe title="Merchant" width="640" height="400" src="https://other-processor.test:8443/card-frame-split"></iframe>');
    case '/card-frame-split': return html('Split embedded checkout', ['pan', 'expiry', 'cvc'].map(fieldName =>
      `<iframe title="${fieldName}" style="display:block;width:520px;height:120px"
        src="https://processor.test:8443/card-hosted-field?kind=${fieldName}"></iframe>`).join('')
      + (searchParams.has('other') ? '<iframe title="Other origin" style="display:block;width:520px;height:120px"'
        + ' src="https://other-processor.test:8443/card-hosted-field?kind=cvc"></iframe>' : ''));
    case '/card-frame-refusals': return html('Ineligible hosted controls',
      '<iframe title="Opaque origin" sandbox="allow-scripts" src="https://processor.test:8443/card-hosted-field?kind=pan"></iframe>'
      + '<iframe title="Hidden" style="visibility:hidden" src="https://processor.test:8443/card-hosted-field?kind=pan"></iframe>'
      + '<iframe title="Tiny" style="width:4px;height:4px" src="https://processor.test:8443/card-hosted-field?kind=pan"></iframe>');
    case '/card-hosted-field': return html('Payment control',
      '<style>body{margin:8px}main{padding:8px}h1{display:none}</style>'
        + (({ pan: cardNumber, expiry: cardExpiry, cvc })[searchParams.get('kind')] || ''));
    case '/identity': {
      const lang = searchParams.get('lang') || 'en';
      return html('Identity checkout', form(identity(lang, searchParams.get('country'), searchParams.has('street')), 'Continue'), '', lang);
    }
    case '/phone-split': {
      const dial = {
        codes: select('dial', 'Dialing code', 'tel-country-code', '+1', '+1 United States'),
        // The shared +1 is told apart by the country of the entry only.
        countries: `<label>Dialing code<select id="dial" autocomplete="tel-country-code"><option value="">Choose</option>${
          [['CA', 'Canada (+1)'], ['US', 'United States (+1)'], ['DE', 'Germany (+49)'], ['AT', 'Austria (+43)']]
            .map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}</select></label>`,
        missing: select('dial', 'Dialing code', 'tel-country-code', '+44', 'United Kingdom (+44)'),
      }[searchParams.get('dial') || 'codes'];
      return html('Split phone', form(field('given', 'First name', 'autocomplete="given-name"')
        + dial + field('phone', 'National number', 'type="tel" autocomplete="tel-national"'), 'Continue'));
    }
    case '/identity-sections': {
      const labelled = searchParams.has('labels');
      const group = (name, legend) => `<fieldset><legend>${legend}</legend>${identity('en', 'US', false, name, !labelled)}</fieldset>`;
      const shipping = group('shipping', 'Shipping address');
      const billing = group('billing', 'Billing address');
      const same = '<label><input type="checkbox" id="same">Billing address same as shipping</label>';
      const checkout = form(searchParams.has('billing-first') ? billing + same + shipping : shipping + same + billing, 'Continue');
      if (!searchParams.has('shadow')) return html('Shipping and billing', checkout);
      return html('Addresses in an open shadow root', '<div id="shadow"></div>', `
        document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(
          '<style>input,select{width:12em;height:32px;margin:6px}label{display:block}</style>' + checkout)};`);
    }
    case '/passkey': return passkeyPage();
    case '/done': return html('Submitted', '<p id="submitted">Local form received</p>');
    default: return html(hostname, '<p>Local lab</p>');
  }
}

export async function serve(home) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', '/CN=MyPass Browser Lab', '-keyout', `${home}/tls.key`,
    '-out', `${home}/tls.crt`], { stdio: 'ignore' });
  const reply = (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src https:; form-action 'self'; base-uri 'none'",
    });
    res.end(fixture(url));
  };
  const servers = [createServer({
    key: readFileSync(`${home}/tls.key`), cert: readFileSync(`${home}/tls.crt`),
  }, reply), createHttpServer(reply)];
  await Promise.all(servers.map((server, i) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen([8443, 8080][i], '127.0.0.1', resolve);
  })));
  return () => { for (const server of servers) server.close(); };
}
