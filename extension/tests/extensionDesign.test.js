const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { tokens } = require('../shared/design.js');
const { LETTER_AVATAR_PALETTE } = require('../shared/entry-visuals.js');
const { PROVIDER_COLORS } = require('../shared/social-sign-in.js');
const { openPopup } = require('./popupHarness.js');

const appCss = fs.readFileSync(path.join(__dirname, '../../src/app.css'), 'utf8');
const extensionCss = tokens('light', 'system-dark', 'forced-dark');

function declarations(css, selector) {
  const opening = css.indexOf(selector + ' {');
  assert.ok(opening >= 0, selector);
  const block = css.slice(opening, css.indexOf('}', opening));
  return Object.fromEntries([...block.matchAll(/((?:--[\w-]+|color-scheme)):\s*([^;]+);/g)]
    .map(([, property, value]) => [property, value]));
}

const light = declarations(extensionCss, 'light');
const dark = declarations(extensionCss, 'forced-dark');

test('extension document and shadow tokens match the desktop in both appearance modes', () => {
  assert.deepEqual(light, declarations(appCss, ':root'));
  assert.deepEqual(dark, declarations(appCss, ':root[data-theme="dark"]'));
  assert.deepEqual(declarations(extensionCss, 'system-dark'), declarations(appCss, ':root:not([data-theme])'));
  assert.deepEqual(declarations(tokens('.panel'), '.panel'), light);
});

const rgb = (hex) => hex.slice(1).match(/../g).map((pair) => parseInt(pair, 16));
const luminance = (channels) => channels.map((channel) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
function assertContrast(foreground, background, minimum, label) {
  const a = luminance(rgb(foreground));
  const b = luminance(background);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  assert.ok(ratio >= minimum, label + ' has ' + ratio.toFixed(2) + ':1 contrast');
}

test('extension text, control borders, accent icons, and avatar letters meet AA', () => {
  for (const [theme, vars] of [['light', light], ['dark', { ...light, ...dark }]]) {
    const surfaces = {
      '--bg': ['plain', '--hover', '--selected-tint'],
      '--canvas': ['plain', '--hover'],
      '--card': ['plain', '--hover'],
      '--popover': ['plain', '--hover', '--selected-tint'],
      '--sidebar-bg': ['plain', '--selected-tint'],
      '--warning-bg': ['plain'],
    };
    for (const [surface, states] of Object.entries(surfaces)) {
      const plain = rgb(vars[surface]);
      for (const interaction of states) {
        const channels = vars[interaction]?.match(/[\d.]+/g).map(Number);
        const background = channels
          ? plain.map((value, i) => value * (1 - channels[3]) + channels[i] * channels[3])
          : plain;
        // Selected popover items and settings navigation use the primary text token.
        const selectedMenu = interaction === '--selected-tint' && surface !== '--bg';
        for (const text of selectedMenu ? ['--text'] : ['--text', '--text-2']) {
          assertContrast(vars[text], background, 4.5, [theme, text, surface, interaction].join(' '));
        }
        assertContrast(vars['--accent'], background, 3, [theme, 'focus ring', surface, interaction].join(' '));
      }
      if (surface !== '--warning-bg') {
        assertContrast(vars['--control-border'], plain, 3, [theme, 'control border', surface].join(' '));
      }
    }
    assertContrast(vars['--accent-text'], rgb(vars['--accent']), 4.5, theme + ' primary button');
    assertContrast(vars['--danger-text'], rgb(vars['--danger']), 4.5, theme + ' destructive button');
    assertContrast(vars['--warning'], rgb(vars['--warning-bg']), 4.5, theme + ' warning');
  }
  for (const tile of LETTER_AVATAR_PALETTE) assertContrast('#ffffff', rgb(tile), 4.5, tile + ' tile letter');
  for (const [provider, color] of Object.entries(PROVIDER_COLORS)) {
    assertContrast('#ffffff', rgb(color), 4.5, provider + ' provider mark');
  }
});

const login = { id: 'login-1', title: 'Studio', username: 'test-login@example.com', entryType: 'Login' };
const result = (credentials) => ({ type: 'credentialList', credentials });

test('search starts focused and reports whole-vault scope even from a site with no matches', async () => {
  const popup = openPopup({ tabUrl: 'https://site.example:8443/login', reply(message) {
    if (message.type === 'getCredentials' || message.type === 'searchEntries') return result([]);
    return {};
  } });
  await popup.advance(0);
  assert.equal(popup.focused(), 'vault-search');
  assert.equal(popup.el('browse-scope').textContent, 'site.example:8443');
  assert.equal(popup.el('empty-add-login').hidden, false);
  popup.el('vault-search').value = 'studio';
  popup.fire('vault-search', 'input');
  assert.equal(popup.el('browse-scope').textContent, 'Whole vault');
  assert.equal(popup.el('category-btn').textContent, 'Filter ▾');
  assert.equal(popup.el('empty-add-login').hidden, true);

  popup.el('vault-search').value = '';
  popup.fire('vault-search', 'input');
  assert.equal(popup.el('browse-scope').textContent, 'site.example:8443');
  popup.fire('empty-add-login', 'click');
  assert.match(popup.windowsCreated[0], /create\.html\?type=Login&url=/);
});

test('the username copy control keeps the popup open and never sends a fill', async () => {
  const copied = [];
  const popup = openPopup({
    clipboard: { async writeText(value) { copied.push(value); } },
    reply(message) { return message.type === 'getCredentials' ? result([login]) : {}; },
  });
  const [row] = popup.el('list').children;
  const [fill, copy] = row.children.find((child) => child.className === 'credential-actions').children;
  assert.equal(fill.type, 'button');
  assert.match(fill.getAttribute('aria-label'), /^Fill: Studio/);
  assert.equal(copy.getAttribute('aria-label'), 'Copy username: Studio');
  const activate = (button, isTrusted) => button.events.click[0]({ isTrusted, stopPropagation() {} });
  await activate(copy, false);
  assert.deepEqual(copied, []);
  await activate(copy, true);
  assert.deepEqual(copied, [login.username]);
  assert.equal(popup.el('copy-status').textContent, 'Copied');
  assert.equal(popup.closed(), 0);
  assert.ok(!popup.sent.some((message) => message.type === 'fillCredential'));
  activate(fill, true);
  assert.equal(popup.sent.at(-1).type, 'fillCredential');
  assert.equal(popup.closed(), 1);
});

test('the Fill button keeps the tab captured when the toolbar popup opened', async () => {
  const openingTab = { id: 17, url: 'https://example.com/sign-in' };
  let activeTab = openingTab;
  const popup = openPopup({
    getActiveTab: () => activeTab,
    webNavigation: { getFrame: async () => ({ documentId: 'opening-doc', url: openingTab.url }) },
    reply(message) { return message.type === 'getCredentials' ? result([login]) : {}; },
  });
  await popup.advance(0);
  activeTab = { id: 39, url: openingTab.url };
  const [row] = popup.el('list').children;
  const fill = row.children.find((child) => child.className === 'credential-actions').children[0];
  assert.match(fill.getAttribute('aria-label'), /^Fill: Studio/);
  fill.events.click[0]({ isTrusted: true, stopPropagation() {} });
  assert.deepEqual(popup.sent.at(-1), {
    type: 'fillCredential', id: login.id, url: openingTab.url, popupTabId: openingTab.id,
    popupDocumentId: 'opening-doc',
  });
});

test('the Fill button names no document when the page moved on before the popup read it', async () => {
  const tab = { id: 17, url: 'https://example.com/sign-in' };
  const popup = openPopup({
    getActiveTab: () => tab,
    webNavigation: { getFrame: async () => ({ documentId: 'later-doc', url: 'https://example.com/other' }) },
    reply(message) { return message.type === 'getCredentials' ? result([login]) : {}; },
  });
  await popup.advance(0);
  const [row] = popup.el('list').children;
  const fill = row.children.find((child) => child.className === 'credential-actions').children[0];
  fill.events.click[0]({ isTrusted: true, stopPropagation() {} });
  assert.equal(popup.sent.at(-1).popupDocumentId, undefined);
});
