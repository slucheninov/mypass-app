// The extension's token source mirrors src/app.css. Its declarations are installed on
// extension documents and inside closed roots without loading assets on a website.
var mypassDesign = (function () {
  const LIGHT = `
    --font: -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
    --sep: 1px solid var(--separator);
    --radius: 7px;
    --radius-row: 9px;
    --radius-card: 12px;
    --radius-sheet: 14px;
    --accent: #197652;
    --accent-text: #ffffff;
    --bg: #ffffff;
    --canvas: #f6f6f7;
    --sidebar-bg: #ececef;
    --card: #ffffff;
    --popover: #ffffff;
    --separator: #e4e4e7;
    --text: #1d1d1f;
    --text-2: #5e5e63;
    --hover: rgba(0, 0, 0, 0.05);
    --selected: rgba(0, 0, 0, 0.08);
    --selected-tint: rgba(25, 118, 82, 0.12);
    --warning: #9a5b00;
    --warning-bg: #fff4dc;
    --danger: #c42f29;
    --danger-text: #ffffff;
    --danger-hover: #e81123;
    --danger-hover-text: #ffffff;
    --favorite: #9a5b00;
    --digit: #1c62c4;
    --symbol: #b3372f;
    --control-bg: #ffffff;
    --segment: #ffffff;
    --control-border: #808086;
    --overlay: rgba(0, 0, 0, 0.32);
    --shadow: 0 8px 28px rgba(0, 0, 0, 0.18), 0 0 0 1px rgba(0, 0, 0, 0.08);
    color-scheme: light;
    --space-1: 2px;
    --space-2: 4px;
    --space-3: 6px;
    --space-4: 8px;
    --space-5: 12px;
    --space-6: 16px;
    --space-7: 20px;
    --space-8: 24px;
    --font-size-xs: 11px;
    --font-size-sm: 12px;
    --font-size-md: 13px;
    --font-size-value: 14px;
    --font-size-lg: 15px;
    --font-size-title: 22px;
    --line-height: 1.4;
    --row-height: 28px;
    --field-height: 30px;
    --pane-header: 52px;
    --content-width: 560px;
    --motion-fast: 120ms ease-out;
    --motion: 180ms ease-out;
  `;
  const DARK = `
    --accent: #45c48c;
    --accent-text: #06170f;
    --bg: #1c1c1e;
    --canvas: #161618;
    --sidebar-bg: #252528;
    --card: #232326;
    --popover: #2a2a2d;
    --separator: #343438;
    --text: #f2f2f4;
    --text-2: #a9a9b0;
    --hover: rgba(255, 255, 255, 0.06);
    --selected: rgba(255, 255, 255, 0.1);
    --selected-tint: rgba(69, 196, 140, 0.18);
    --warning: #ffc53d;
    --warning-bg: #3a2f16;
    --danger: #ff7b73;
    --danger-text: #251010;
    --favorite: #ffc53d;
    --digit: #7db4ff;
    --symbol: #ff9a92;
    --control-bg: #1c1c1e;
    --segment: #55555b;
    --control-border: #7c7c84;
    --overlay: rgba(0, 0, 0, 0.55);
    --shadow: 0 8px 28px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(255, 255, 255, 0.1);
    color-scheme: dark;
  `;

  function tokens(base, systemDark = base, forcedDark) {
    return `${base} {${LIGHT}}
      @media (prefers-color-scheme: dark) { ${systemDark} {${DARK}} }
      ${forcedDark ? `${forcedDark} {${DARK}}` : ''}`;
  }

  function applyToDocument(document) {
    if (!document.defaultView?.CSSStyleSheet) return;
    const sheet = new document.defaultView.CSSStyleSheet();
    sheet.replaceSync(tokens(':root', ':root:not([data-theme="light"])', ':root[data-theme="dark"]'));
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }

  const KEY_ICON_PATH_D = 'M20 60.5a30 30 0 1 1 24 0V66l6 7-7 7 7 8-7 7 7 9-15 17q-3 3-6 0l-7-7q-2-2-2-6Z'
      + 'M32 13a8 8 0 1 0 0 16a8 8 0 1 0 0-16Z';

  // Draw the MyPass key locally. A DOM-built path works with Trusted Types and needs no URL.
  function keyGlyph(document, width = 12, height = 24) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 64 128');
    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('d', KEY_ICON_PATH_D);
    svg.appendChild(path);
    return svg;
  }

  const BRAND_CSS = `
    .mypass-brand {
      display: flex;
      align-items: center;
      gap: var(--space-3);
      min-width: 0;
      color: var(--text-2);
      font-size: var(--font-size-sm);
      font-weight: 600;
    }
    .mypass-brand svg { flex: none; color: var(--accent); }
  `;

  function brand(document, label) {
    const mark = document.createElement('span');
    mark.setAttribute('class', 'mypass-brand');
    mark.appendChild(keyGlyph(document, 8, 16));
    const name = document.createElement('span');
    name.textContent = label;
    mark.appendChild(name);
    return mark;
  }

  return { tokens, applyToDocument, keyGlyph, KEY_ICON_PATH_D, brand, BRAND_CSS };
})();

if (typeof module !== 'undefined') module.exports = mypassDesign;
