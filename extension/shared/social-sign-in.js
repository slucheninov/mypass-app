// Social sign-in: which "Sign in with ..." button (Google, Facebook, Apple, Microsoft, GitHub, X) the
// person clicked on a site, so MyPass can remember it and point at the same button next time.
// This file only decides and draws; content.js wires the page events and background.js talks to
// the app. Three signals name a provider, strongest first:
//   1. an SDK marker (`.g_id_signin`, `.fb-login-button`, `#appleid-signin`, `data-provider`);
//   2. a link or form target on the provider's OAuth host (accounts.google.com,
//      facebook.com/dialog/oauth, appleid.apple.com, login.microsoftonline.com, login.microsoft.com, login.live.com,
//      github.com/login/oauth, x.com/i/oauth2) or a site path such as /auth/google;
//   3. the button text, aria-label or title ("Sign in with Google", "Увійти через Google",
//      "Войти через Google", "Mit Google anmelden").
//
// Classic script. The only top-level name is the `mypassSocialSignIn` bag.

var mypassSocialSignIn = (function () {
  var PROVIDERS = ['google', 'facebook', 'apple', 'microsoft', 'github', 'x'];
  var PROVIDER_NAMES = {
    google: 'Google', facebook: 'Facebook', apple: 'Apple', microsoft: 'Microsoft', github: 'GitHub', x: 'X'
  };
  var PROVIDER_COLORS = {
    google: '#4285f4', facebook: '#1877f2', apple: '#1d1d1f', microsoft: '#00a4ef', github: '#24292f', x: '#000000'
  };
  var CREDENTIAL_MARKS = {
    passkey: { symbol: '⚿', color: '#315b77' },
    password: { symbol: '●', color: '#5e5374' }
  };
  function isCredentialMethod(value) {
    return value === 'passkey' || value === 'password';
  }
  function buildProviderMark(doc, provider, label) {
    if (!isProvider(provider) && !isCredentialMethod(provider)) return null;
    var credential = isCredentialMethod(provider) ? CREDENTIAL_MARKS[provider] : null;
    var mark = doc.createElement('span');
    mark.setAttribute('class', 'social-sign-in-mark');
    mark.dataset.provider = provider;
    mark.style.backgroundColor = credential ? credential.color : PROVIDER_COLORS[provider];
    mark.textContent = credential ? credential.symbol : PROVIDER_NAMES[provider].charAt(0);
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', label);
    return mark;
  }

  // A queued confirmation waits this long for the vault to be unlocked, then it is dropped.
  var PENDING_TTL_MS = 10 * 60 * 1000;
  var RING_COLOR = '#73b359';
  // The frame heuristic: the last trusted pointer event of the page must have been over the
  // provider frame (its box grown by the slop: pointer events over a cross-origin frame go to the
  // frame, so the page's last one lands on or just outside its edge) at most this long before the
  // page lost focus to it.
  var FRAME_POINTER_WINDOW_MS = 1500;
  var FRAME_POINTER_SLOP_PX = 8;
  // The hosts whose own button frames the heuristic trusts (never a site's /auth/<provider> path).
  var FRAME_HOSTS = {
    'accounts.google.com': 'google',
    'appleid.apple.com': 'apple',
    'www.facebook.com': 'facebook',
    'web.facebook.com': 'facebook',
    'facebook.com': 'facebook',
    'login.microsoftonline.com': 'microsoft',
    'login.live.com': 'microsoft',
    'github.com': 'github'
  };
  var MAX_TEXT = 120;
  var PUBLIC_PROVIDER_LINK = Symbol('public provider link');
  var PUBLIC_PROVIDER_HOST = /(?:^|\.)(?:google|facebook|apple|microsoft|github|x|twitter|live|microsoftonline)\.com$/;
  // What a click can land on: the clickable element itself, or an SDK container around it.
  var CONTROLS = 'a[href],button,[role="button"],input[type="submit"],input[type="button"]';
  var INTERACTIVE_CONTROLS = 'button,a,input,select,textarea,[role="button"],[role="link"]';
  var CLICKABLE = CONTROLS + ',[data-provider],.g_id_signin,.fb-login-button,#appleid-signin';
  var CANDIDATES = CLICKABLE + ',iframe[src]';

  var PROVIDER_WORD = /\b(google|facebook|apple|microsoft|github)\b/;
  // Lowercased, single-spaced phrases that put a provider name after them.
  var PHRASES = [
    // en
    'sign in with', 'sign in using', 'sign in via', 'sign in through', 'signin with', 'log in with',
    'login with', 'log in using', 'log in via', 'continue with', 'sign up with', 'connect with',
    'register with',
    // de
    'anmelden mit', 'einloggen mit', 'weiter mit', 'fortfahren mit', 'registrieren mit',
    // uk
    'увійти через', 'увійти за допомогою', 'увійти з', 'вхід через', 'продовжити з',
    'продовжити через', 'зареєструватися через',
    // ru
    'войти через', 'войти с помощью', 'войти с', 'вход через', 'продолжить с', 'продолжить через',
    'зарегистрироваться через'
  ];
  // German also puts the verb last: "Mit Google anmelden".
  var VERB_LAST = /\bmit (google|facebook|apple|microsoft|github) (anmelden|einloggen|fortfahren|registrieren)\b/;

  function isProvider(value) {
    return PROVIDERS.indexOf(value) !== -1;
  }

  function normalize(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, MAX_TEXT * 2);
  }

  // Match the whole label so compound words, unrelated actions and close buttons do not count.
  function isXSignInPhrase(value) {
    var label = value.replace(/[.!?,:;…→➜➡›» ]+$/, '');
    if (/^mit (?:[xх𝕏]|twitter) (?:anmelden|einloggen|fortfahren|registrieren)$/u.test(label)) return true;
    var phrase = label.match(/^(.+?) (?:[xх𝕏](?: account)?(?: *\(twitter\)| *\/ *twitter)?|twitter)$/u);
    // Also accept the prepositions from PHRASES on their own when a button drops the sign-in verb.
    return !!phrase && (PHRASES.indexOf(phrase[1]) !== -1
      || /^(?:with|via|mit|через|за допомогою|з|с помощью|с)$/.test(phrase[1]));
  }

  // A phrase plus a provider name, in one short label. Long text (a paragraph about Google) is
  // never a button label.
  function providerFromText(text) {
    var value = normalize(text);
    if (!value || value.length > MAX_TEXT) return null;
    var verbLast = value.match(VERB_LAST);
    if (verbLast) return verbLast[1];
    for (var i = 0; i < PHRASES.length; i += 1) {
      var at = value.indexOf(PHRASES[i]);
      if (at === -1) continue;
      var after = value.slice(at + PHRASES[i].length).match(PROVIDER_WORD);
      if (after) return after[1];
    }
    return isXSignInPhrase(value) ? 'x' : null;
  }

  // A bare provider name ("Google") in an aria-label or title: icon-only buttons say no more.
  function providerFromName(text) {
    var value = normalize(text);
    if (value === 'twitter') return 'x';
    return value !== 'x' && isProvider(value) ? value : null;
  }

  // The provider of an OAuth or site auth target, or a signal to ignore a public provider link.
  function classifyTarget(href, base) {
    if (typeof href !== 'string' || !href || href.length > 4096) return null;
    var url;
    try {
      url = new URL(href, base || undefined);
    } catch (error) {
      return null;
    }
    var host = url.hostname.toLowerCase().replace(/\.$/, '');
    var path = url.pathname.toLowerCase();
    if (url.protocol === 'https:') {
      if (host === 'accounts.google.com') return 'google';
      if ((host === 'facebook.com' || /\.facebook\.com$/.test(host)) && /^\/(v[\d.]+\/)?dialog\/oauth/.test(path)) {
        return 'facebook';
      }
      if (host === 'appleid.apple.com') return 'apple';
      if (host === 'login.microsoftonline.com' || host === 'login.microsoft.com' || host === 'login.live.com') return 'microsoft';
      if (host === 'github.com' && /^\/login\/oauth(\/|$)/.test(path)) return 'github';
      if ((host === 'x.com' || host === 'twitter.com') && /^\/i\/oauth2(\/|$)/.test(path)) return 'x';
      if (/^(?:api\.)?(?:x|twitter)\.com$/.test(host) && /^\/oauth\/(?:authenticate|authorize)(\/|$)/.test(path)) return 'x';
      if ((host === 'api.x.com' || host === 'api.twitter.com') && /^\/oauth\/?$/.test(path)) return 'x';
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    // A provider's own pages over http or https (a profile, a share link) are never a sign-in target.
    if (PUBLIC_PROVIDER_HOST.test(host) && !isSameOrigin(url, base)) return PUBLIC_PROVIDER_LINK;
    var own = path.match(/\/(?:auth|oauth2?|login|signin|sign-in|sso|connect|social|accounts)\/(?:(google|facebook|apple|microsoft|github)(?:[\/._-]|$)|(x|twitter)(?:\/|$))/);
    if (!own) return null;
    if (own[2]) return isSameOrigin(url, base) ? 'x' : null;
    return own[1];
  }

  // Full-origin comparison deliberately excludes sibling hosts, such as auth.example.com from www.example.com.
  function isSameOrigin(url, base) {
    return !!base && url.origin === new URL(base).origin;
  }

  function providerFromHref(href, base) {
    var target = classifyTarget(href, base);
    return target === PUBLIC_PROVIDER_LINK ? null : target;
  }

  // The provider of a button frame served by the provider's own sign-in host, or null.
  function providerFromFrameSrc(src, base) {
    if (typeof src !== 'string' || !src || src.length > 4096) return null;
    try {
      var url = new URL(src, base || undefined);
      if (url.protocol !== 'https:') return null;
      var host = url.hostname.toLowerCase().replace(/\.$/, '');
      return Object.prototype.hasOwnProperty.call(FRAME_HOSTS, host) ? FRAME_HOSTS[host] : null;
    } catch (error) {
      return null;
    }
  }

  function attr(el, name) {
    return el && typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
  }

  function hasClass(el, name) {
    var value = attr(el, 'class');
    return !!value && (' ' + value + ' ').indexOf(' ' + name + ' ') !== -1;
  }

  function providerFromMarkers(el) {
    if (!el) return null;
    if (hasClass(el, 'g_id_signin') || hasClass(el, 'abcRioButton')) return 'google';
    if (hasClass(el, 'fb-login-button')) return 'facebook';
    if (attr(el, 'id') === 'appleid-signin' || hasClass(el, 'appleid-signin')) return 'apple';
    var declared = normalize(attr(el, 'data-provider'));
    if (declared === 'x' || declared === 'twitter') return 'x';
    if (declared) {
      for (var i = 0; i < PROVIDERS.length; i += 1) {
        var provider = PROVIDERS[i];
        if (provider !== 'x' && declared.indexOf(provider) !== -1) return provider;
      }
    }
    return null;
  }

  function targetOf(el, base) {
    var tag = String(el.tagName || '').toLowerCase();
    if (tag === 'a') return classifyTarget(attr(el, 'href'), base);
    if (tag === 'iframe') return classifyTarget(attr(el, 'src'), base);
    var direct = classifyTarget(attr(el, 'formaction') || attr(el, 'data-href'), base);
    if (direct) return direct;
    if (typeof el.closest !== 'function') return null;
    var anchor = el.closest('a[href]');
    var link = classifyTarget(attr(anchor, 'href'), base);
    if (link) return link;
    var form = el.closest('form');
    var type = normalize(attr(el, 'type'));
    if (form && (tag === 'button' ? type === '' || type === 'submit' : type === 'submit')) {
      return classifyTarget(attr(form, 'action'), base);
    }
    return null;
  }

  // The provider an element names and how strongly (3 marker, 2 link, 1 text), or null.
  function detect(el, base) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    var link = targetOf(el, base);
    if (link === PUBLIC_PROVIDER_LINK) return null;
    var marker = providerFromMarkers(el);
    if (marker) return { provider: marker, score: 3 };
    if (link) return { provider: link, score: 2 };
    var label = attr(el, 'aria-label');
    var title = attr(el, 'title');
    var value = String(el.tagName || '').toLowerCase() === 'input' ? attr(el, 'value') : null;
    var text = String(el.tagName || '').toLowerCase() === 'iframe' ? '' : el.textContent;
    var fromText = providerFromText(label) || providerFromText(title) || providerFromText(value)
      || providerFromText(text) || providerFromName(label) || providerFromName(title);
    return fromText ? { provider: fromText, score: 1 } : null;
  }

  // The provider of the sign-in button a click landed on, or null. Walks up from the target to
  // the nearest clickable element (and SDK containers around it, a few levels at most).
  function providerForClickTarget(target, base) {
    var el = target && target.nodeType === 3 ? target.parentElement : target;
    var hops = 0;
    while (el && hops < 6) {
      var clickable = typeof el.closest === 'function' ? el.closest(CLICKABLE) : null;
      if (!clickable) return null;
      var found = detect(clickable, base);
      if (found) return found.provider;
      el = clickable.parentElement;
      hops += 1;
    }
    return null;
  }

  function isHttpsUrl(value) {
    try {
      var url = new URL(String(value || ''));
      return url.protocol === 'https:' && !!url.hostname;
    } catch (error) {
      return false;
    }
  }

  // The message a click sends, or null: a trusted click (never a script's `click()`) on an
  // https page with the setting on, that landed on a recognised sign-in button.
  function recordMessageForClick(event, context) {
    if (!event || event.isTrusted !== true) return null;
    if (!context || context.enabled === false || !isHttpsUrl(context.pageUrl)) return null;
    var provider = providerForClickTarget(event.target, context.pageUrl);
    return provider ? { type: 'recordSocialSignIn', pageUrl: context.pageUrl, provider: provider, source: 'click' } : null;
  }

  // Whether the trusted pointer `{x, y, at}` (client coordinates, ms) was over `rect` at most
  // FRAME_POINTER_WINDOW_MS before `now`.
  function pointerWasOver(pointer, rect, now) {
    if (!pointer || !rect || typeof now !== 'number') return false;
    var x = pointer.x;
    var y = pointer.y;
    var at = pointer.at;
    if (![x, y, at, rect.left, rect.top, rect.width, rect.height].every(function (n) {
      return typeof n === 'number' && isFinite(n);
    })) return false;
    if (rect.width <= 0 || rect.height <= 0) return false;
    var age = now - at;
    if (age < 0 || age > FRAME_POINTER_WINDOW_MS) return false;
    var slop = FRAME_POINTER_SLOP_PX;
    return x >= rect.left - slop && x <= rect.left + rect.width + slop
      && y >= rect.top - slop && y <= rect.top + rect.height + slop;
  }

  // A sign-in button that is a cross-origin iframe (Google's rendered button) never shows the
  // click to this page: the window loses focus to the frame instead. That counts only for a frame
  // served by the provider's own sign-in host, with a live user activation, and when the page's
  // last trusted pointer event (`context.pointer`, which page script cannot synthesize) was over
  // that frame within FRAME_POINTER_WINDOW_MS of the blur (`context.now`). Focus moved by script
  // alone never records. The bridge treats the result as weaker than a click (`source: frame`):
  // it never creates an entry and never overrides the once-a-day limit.
  function recordMessageForFrameFocus(event, context, doc, nav) {
    if (!event || event.isTrusted !== true) return null;
    if (!context || context.enabled === false || !isHttpsUrl(context.pageUrl)) return null;
    var active = doc && doc.activeElement;
    if (!active || String(active.tagName || '').toLowerCase() !== 'iframe') return null;
    var provider = providerFromFrameSrc(attr(active, 'src'), context.pageUrl);
    if (!provider) return null;
    var activation = nav && nav.userActivation;
    if (!activation || activation.isActive !== true) return null;
    var rect = typeof active.getBoundingClientRect === 'function' ? active.getBoundingClientRect() : null;
    if (!pointerWasOver(context.pointer, rect, context.now)) return null;
    return { type: 'recordSocialSignIn', pageUrl: context.pageUrl, provider: provider, source: 'frame' };
  }

  // The visible buttons of `provider` on the page, strongest signal first, then document order.
  function findProviderButtons(root, provider, isVisible, base) {
    if (!root || typeof root.querySelectorAll !== 'function' || !isProvider(provider)) return [];
    var visible = typeof isVisible === 'function' ? isVisible : function () { return true; };
    var found = [];
    var seen = [];
    Array.prototype.forEach.call(root.querySelectorAll(CANDIDATES), function (el, index) {
      var hit = detect(el, base);
      if (!hit || hit.provider !== provider || !visible(el)) return;
      // A marker container and the button inside it are one button: keep the outermost.
      for (var i = 0; i < seen.length; i += 1) {
        if (typeof seen[i].contains === 'function' && seen[i].contains(el)) return;
      }
      seen.push(el);
      found.push({ el: el, score: hit.score, index: index });
    });
    found.sort(function (a, b) { return b.score - a.score || a.index - b.index; });
    return found.map(function (item) { return item.el; });
  }

  function findPasskeyButton(root, isVisible) {
    var passkey = /\bpasskeys?\b|ключ(?:ем|ом|ами|і|и|а)? доступ[уа]/iu;
    var otherAction = [
      /\b(?:learn|create|add|register|set[ -]?up|manage)\b/u,
      /дізнатися|створити|додати|зареєструвати|налаштувати|керувати/u,
      /узнать|создать|добавить|зарегистрировать|настроить|управлять/u,
      /\b(?:erfahren|erstellen|hinzufügen|registrieren|einrichten|verwalten)\b/u
    ];
    var link;
    for (var el of root.querySelectorAll(CONTROLS)) {
      var labels = [attr(el, 'aria-label'), el.innerText ?? el.textContent];
      if (el.tagName === 'INPUT') labels.push(el.value);
      labels = labels.map(normalize);
      if (!labels.some(function (label) { return passkey.test(label); })
          || labels.some(function (label) {
            return otherAction.some(function (pattern) { return pattern.test(label); });
          }) || !isVisible(el)) continue;
      if (el.tagName !== 'A' || attr(el, 'role') === 'button') return el;
      if (!link) link = el;
    }
    return link;
  }

  // The ring's box in document coordinates: the button's box grown by `pad` on every side.
  function highlightBox(rect, scrollX, scrollY, pad) {
    var grow = typeof pad === 'number' ? pad : 4;
    return {
      left: Math.round(rect.left + (scrollX || 0) - grow),
      top: Math.round(rect.top + (scrollY || 0) - grow),
      width: Math.round(rect.width + grow * 2),
      height: Math.round(rect.height + grow * 2)
    };
  }

  // The overlay: a host outside the page's layout (absolutely positioned under <html>, no pointer
  // events) with a closed shadow root, so the page's CSS cannot restyle it and it cannot move
  // anything. Only the optional confirmation buttons accept pointer events.
  function buildHighlight(doc, label, actions) {
    var host = doc.createElement('mypass-social-sign-in');
    host.setAttribute('data-mypass-social-highlight', '');
    host.style.cssText = 'all:initial;position:absolute;pointer-events:none;z-index:2147483646;'
      + 'left:0;top:0;width:0;height:0;display:block;';
    var shadow = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'closed' }) : host;
    var ring = doc.createElement('div');
    ring.setAttribute('data-part', 'ring');
    ring.style.cssText = 'box-sizing:border-box;position:absolute;inset:0;pointer-events:none;border:2px '
      + (actions ? 'dashed ' : 'solid ') + RING_COLOR + ';'
      + 'border-radius:8px;box-shadow:0 0 0 3px rgba(115,179,89,0.25);';
    var badge = doc.createElement('div');
    badge.setAttribute('data-part', 'badge');
    if (!actions) badge.setAttribute('role', 'tooltip');
    badge.style.cssText = 'position:absolute;left:0;bottom:100%;width:max-content;pointer-events:none;margin-bottom:4px;padding:3px 8px;'
      + 'border-radius:6px;background:' + RING_COLOR + ';color:#fff;white-space:nowrap;'
      + 'font:600 12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;'
      + 'box-shadow:0 1px 4px rgba(0,0,0,0.2);';
    badge.textContent = label;
    if (actions) {
      appendHighlightControl(doc, badge, '✓', actions.rememberLabel, actions.remember);
      appendHighlightControl(doc, badge, '✗', actions.dismissLabel, actions.dismiss);
    }
    shadow.appendChild(ring);
    shadow.appendChild(badge);
    return { host: host, ring: ring, badge: badge };
  }

  function appendHighlightControl(doc, badge, glyph, label, activate) {
    var button = doc.createElement('button');
    button.setAttribute('type', 'button');
    button.setAttribute('aria-label', label);
    button.style.cssText = 'pointer-events:auto;cursor:pointer;margin-left:4px;min-width:24px;min-height:24px;'
      + 'padding:0 4px;border:0;border-radius:4px;background:#fff;color:#263820;font:inherit;';
    button.textContent = glyph;
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      if (event.isTrusted === true) activate();
    });
    badge.appendChild(button);
  }

  function placeHighlight(host, rect, scrollX, scrollY) {
    var box = highlightBox(rect, scrollX, scrollY);
    host.style.left = box.left + 'px';
    host.style.top = box.top + 'px';
    host.style.width = box.width + 'px';
    host.style.height = box.height + 'px';
    return box;
  }

  var BADGE_GAP = 4;
  var MAX_BADGE_COLLISION_CONTROLS = 256;

  function placeOutsideBadge(badge, below) {
    badge.style.left = '0';
    badge.style.right = 'auto';
    badge.style.top = below ? '100%' : 'auto';
    badge.style.bottom = below ? 'auto' : '100%';
    badge.style.marginTop = below ? BADGE_GAP + 'px' : '0';
    badge.style.marginBottom = below ? '0' : BADGE_GAP + 'px';
  }

  function overlaps(a, b) {
    return b.width > 0 && b.height > 0
      && a.left < b.left + b.width && b.left < a.left + a.width
      && a.top < b.top + b.height && b.top < a.top + a.height;
  }

  function clearBadgePositions(doc, win, target, positions) {
    var viewportWidth = doc.documentElement.clientWidth;
    var viewportHeight = doc.documentElement.clientHeight;
    var fits = positions.filter(function (pos) {
      return pos.left >= 0 && pos.top >= 0
        && pos.left + pos.width <= viewportWidth && pos.top + pos.height <= viewportHeight;
    });
    if (!fits.length) return fits;
    var controls = doc.querySelectorAll(INTERACTIVE_CONTROLS);
    // On control-heavy pages, leave the ring alone if we cannot check every potential collision.
    if (controls.length > MAX_BADGE_COLLISION_CONTROLS) return [];
    for (var i = 0; i < controls.length && fits.length; i += 1) {
      var control = controls[i];
      if (control === target || target.contains(control) || control.contains(target)) continue;
      var rect = control.getBoundingClientRect();
      if (!fits.some(function (pos) { return overlaps(pos, rect); })) continue;
      var style = win.getComputedStyle(control);
      if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') continue;
      fits = fits.filter(function (pos) { return !overlaps(pos, rect); });
    }
    return fits;
  }

  function placeBadge(doc, win, highlight, box) {
    var badge = highlight.badge;
    var left = box.left - (win.scrollX || 0);
    var top = box.top - (win.scrollY || 0);
    badge.style.display = '';
    var measured = badge.getBoundingClientRect();
    var width = measured.width;
    var height = measured.height;
    var aboveTop = top - BADGE_GAP - height;
    if (highlight.hasActions) {
      // Keep the Remember and Dismiss controls available even when space is tight.
      placeOutsideBadge(badge, aboveTop < 0);
      return;
    }
    var positions = [
      { placement: 'above', left: left, top: aboveTop, width: width, height: height },
      { placement: 'below', left: left, top: top + box.height + BADGE_GAP, width: width, height: height },
      { placement: 'inside', left: left + box.width - BADGE_GAP - width, top: top - height / 2, width: width, height: height }
    ];
    var choice = clearBadgePositions(doc, win, highlight.target, positions)[0];
    if (!choice) {
      badge.style.display = 'none';
      return;
    }
    if (choice.placement !== 'inside') {
      placeOutsideBadge(badge, choice.placement === 'below');
      return;
    }
    badge.style.left = 'auto';
    badge.style.right = BADGE_GAP + 'px';
    badge.style.top = -height / 2 + 'px';
    badge.style.bottom = 'auto';
    badge.style.marginTop = '0';
    badge.style.marginBottom = '0';
  }

  // The lowercase host of an https URL, or null.
  function httpsHost(value) {
    try {
      var url = new URL(String(value || ''));
      return url.protocol === 'https:' && url.hostname ? url.hostname.toLowerCase() : null;
    } catch (error) {
      return null;
    }
  }

  // What a page may learn from a lookup. The ring is part of the page's DOM, so the page can see
  // it: only a method recorded on exactly this page's host (`response.host`) is passed on, never
  // one recorded on a sibling host under the same registrable domain or picked in the app (no
  // host). Anything else reaches the page as "no method" (`enabled` is kept).
  function responseForPage(response, pageUrl) {
    if (!response || response.type !== 'socialSignIn') return response;
    var host = httpsHost(pageUrl);
    var recorded = typeof response.host === 'string' ? response.host.toLowerCase() : null;
    if (response.enabled !== false && host && recorded === host && (isProvider(response.provider) || isCredentialMethod(response.provider))) {
      return { type: 'socialSignIn', enabled: true, provider: response.provider, host: recorded };
    }
    return { type: 'socialSignIn', enabled: response.enabled !== false };
  }

  // ---- profile observations (the service worker) ---------------------------------------------
  var UNCONFIRMED_TTL_MS = 90 * 24 * 60 * 60 * 1000;
  var UNCONFIRMED_MAX_HOSTS = 200;
  var SAVE_CARD_CLICK_MS = 600_000;

  function isCanonicalHttpsHost(host) {
    return typeof host === 'string' && httpsHost('https://' + host) === host;
  }

  function isClickId(value) {
    return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  }

  function matchesSaveCardTrigger(observation, trigger, now) {
    var clickedAt = observation?.lastSeen;
    if (!isProvider(observation?.provider) || !Number.isFinite(clickedAt)
        || clickedAt < 0 || clickedAt > now || now - clickedAt > SAVE_CARD_CLICK_MS || !trigger) return false;
    if (Number.isFinite(trigger.navigationStart)) return clickedAt < trigger.navigationStart;
    return isClickId(trigger.clickId) && observation.clickId === trigger.clickId
      && observation.provider === trigger.provider && clickedAt === trigger.clickedAt;
  }

  function pruneUnconfirmed(records, now) {
    if (!records || typeof records !== 'object' || !Number.isFinite(now) || now < 0) return {};
    var live = [];
    Object.entries(records).forEach(function (entry) {
      var host = entry[0];
      var record = entry[1];
      if (!isCanonicalHttpsHost(host) || !record || !isProvider(record.provider)) return;
      var firstSeen = record.firstSeen;
      var lastSeen = record.lastSeen;
      if (!Number.isFinite(firstSeen) || !Number.isFinite(lastSeen) || firstSeen < 0
          || firstSeen > lastSeen) return;
      lastSeen = Math.min(lastSeen, now);
      if (now - lastSeen >= UNCONFIRMED_TTL_MS) return;
      live.push([host, { provider: record.provider, firstSeen: Math.min(firstSeen, lastSeen), lastSeen: lastSeen,
        ...(isClickId(record.clickId) && { clickId: record.clickId }) }]);
    });
    live.sort(function (a, b) {
      var timeOrder = a[1].lastSeen - b[1].lastSeen;
      if (timeOrder !== 0) return timeOrder;
      if (a[0] < b[0]) return -1;
      if (a[0] > b[0]) return 1;
      return 0;
    });
    return Object.fromEntries(live.slice(-UNCONFIRMED_MAX_HOSTS));
  }

  function addUnconfirmed(records, host, provider, now, clickId) {
    var next = pruneUnconfirmed(records, now);
    if (!isCanonicalHttpsHost(host) || !isProvider(provider) || !Number.isFinite(now) || now < 0) return next;
    var previous = Object.hasOwn(next, host) ? next[host] : null;
    var firstSeen = previous && previous.provider === provider ? previous.firstSeen : now;
    return pruneUnconfirmed({ ...next, [host]: { provider: provider, firstSeen: firstSeen, lastSeen: now, clickId } }, now);
  }

  function sameObservation(a, b) {
    return !!a && !!b && a.provider === b.provider && a.firstSeen === b.firstSeen
      && a.lastSeen === b.lastSeen && a.clickId === b.clickId;
  }

  // ---- the page (content.js, the top frame of an https page) --------------------------------
  // The service worker mirrors the app's "Remember how I sign in" setting into storage.local
  // under this key and answers lookups; the page reads the mirror and follows its changes.
  var SETTING_KEY = 'socialSignInEnabled';
  var FIND_RETRY_MS = [1000, 2500, 5000];
  var LAYOUT_POLL_MS = 100;
  var LAYOUT_POLL_TICKS = 20;
  var COLLISION_RECHECK_MS = 100;

  // Starts the page side: records trusted sign-in clicks while the setting is on, and rings the
  // button remembered for exactly this host. `env` is the page's world (content.js passes the
  // real one, tests a fake): window, document, location, storage (storage.local: get), storageChanged
  // (storage.onChanged), sendMessage(message, callback), t(key, substitutions), now(),
  // setTimeout, requestAnimationFrame, cancelAnimationFrame and the observer constructors.
  // A page load always asks the service worker (which answers
  // from its cache at most once a minute while the setting is off), so a cached "off" never
  // suppresses a later "on". Returns `{ stop, snapshot }`.
  function startPage(env) {
    var win = env.window;
    var doc = env.document;
    var loc = env.location;
    var now = typeof env.now === 'function' ? env.now : function () { return Date.now(); };
    var enabled = null;
    var highlight = null;
    var remembered = null;
    var unconfirmed = null;
    var revision = 0;
    var actionInFlight = false;
    var lastPointer = null;
    var stopped = false;
    var listeners = [];

    // An extension reload invalidates this script's context while its DOM and listeners stay on
    // the page; every entry point checks and, once the context is gone, removes the ring and
    // every listener instead of throwing "Extension context invalidated".
    function alive() {
      if (stopped) return false;
      if (typeof env.contextAlive === 'function' && !env.contextAlive()) {
        stop();
        return false;
      }
      return true;
    }
    function guarded(fn) {
      return function (a, b) {
        if (alive()) fn(a, b);
      };
    }
    function on(target, type, fn, options) {
      if (!target || typeof target.addEventListener !== 'function') return;
      var wrapped = guarded(fn);
      target.addEventListener(type, wrapped, options);
      listeners.push([target, type, wrapped, options]);
    }
    function send(message, callback) {
      if (!message || !alive()) return;
      try {
        env.sendMessage(message, callback || function () {});
      } catch (error) {
        stop();
      }
    }
    function rendered(node) {
      if (!node || typeof node.getBoundingClientRect !== 'function') return false;
      var rect = node.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      var style = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(node) : null;
      return !(style && (style.visibility === 'hidden' || style.display === 'none'));
    }
    function clearHighlight() {
      if (!highlight) return;
      if (highlight.resizeObserver) highlight.resizeObserver.disconnect();
      if (highlight.mutationObserver) highlight.mutationObserver.disconnect();
      if (highlight.frame != null) env.cancelAnimationFrame(highlight.frame);
      stopCollisionRecheck(highlight);
      stopLayoutPoll(highlight);
      if (typeof highlight.host.remove === 'function') highlight.host.remove();
      highlight = null;
    }
    function place(force) {
      if (!highlight) return;
      if (!highlight.target.isConnected) {
        // The page replaced the button: search again under the same revision, so an action
        // already in flight still lands.
        var provider = highlight.provider;
        var version = highlight.version;
        clearHighlight();
        findWithRetries(provider, version, 0);
        return;
      }
      var rect = highlight.target.getBoundingClientRect();
      var last = highlight.rect;
      var moved = !last || rect.left !== last.left || rect.top !== last.top
        || rect.width !== last.width || rect.height !== last.height;
      if (!force && !moved) return;
      if (moved) highlight.probedStableRect = false;
      stopCollisionRecheck(highlight);
      highlight.rect = rect;
      var box = placeHighlight(highlight.host, rect, win.scrollX, win.scrollY);
      placeBadge(doc, win, highlight, box);
    }
    function schedulePlace(force) {
      var shown = highlight;
      if (!shown || stopped) return;
      if (force) shown.forcePlace = true;
      if (shown.frame != null) return;
      shown.frame = env.requestAnimationFrame(function () {
        shown.frame = null;
        var force = shown.forcePlace;
        shown.forcePlace = false;
        if (highlight === shown && alive()) place(force);
      });
    }
    function scheduleForcedPlace() {
      schedulePlace(true);
    }
    function stopCollisionRecheck(shown) {
      if (shown.collisionRecheck == null) return;
      win.clearTimeout(shown.collisionRecheck);
      shown.collisionRecheck = null;
    }
    function scheduleCollisionRecheck(shown) {
      if (shown.hasActions || shown.collisionRecheck != null) return;
      // Layout mutations can move neighboring controls without moving the target.
      // One trailing timer bounds scans even while mutations arrive every frame.
      shown.collisionRecheck = win.setTimeout(function () {
        shown.collisionRecheck = null;
        if (highlight === shown && alive()) scheduleForcedPlace();
      }, COLLISION_RECHECK_MS);
    }
    function stopLayoutPoll(shown) {
      if (shown.layoutPoll == null) return;
      win.clearInterval(shown.layoutPoll);
      shown.layoutPoll = null;
    }
    function startLayoutPoll(shown) {
      shown.pollTicks = LAYOUT_POLL_TICKS;
      shown.layoutPoll = win.setInterval(function () {
        if (highlight !== shown || !alive()) return;
        // Most checks only read one rect. Recheck badge collisions when it moves.
        place(false);
        if (--shown.pollTicks === 0) stopLayoutPoll(shown);
      }, LAYOUT_POLL_MS);
    }
    function affectsLayout(record) {
      if (record.type === 'childList') return true;
      var name = record.attributeName;
      // MutationObserver's attributeFilter cannot express the aria-* prefix.
      return name === 'class' || name === 'style' || name === 'hidden' || name === 'role'
        || (name && name.startsWith('aria-'));
    }
    function show(provider, version) {
      clearHighlight();
      var target = provider === 'passkey'
        ? findPasskeyButton(doc, rendered)
        : findProviderButtons(doc, provider, rendered, loc.href)[0];
      if (!target) return false;
      var observation = unconfirmed;
      function act(action) {
        if (highlight && highlight.host === overlay.host) actOnObservation(action, observation, version);
      }
      var actions = observation ? {
        rememberLabel: env.t('socialSignInRemember'),
        dismissLabel: env.t('socialSignInDismiss'),
        remember: function () { act('confirm'); },
        dismiss: function () { act('dismiss'); }
      } : undefined;
      var label = provider === 'passkey' ? env.t('socialSignInLastTimePasskey')
        : env.t(observation ? 'socialSignInRememberQuestion' : 'socialSignInLastTime', [PROVIDER_NAMES[provider]]);
      var overlay = buildHighlight(doc, label, actions);
      doc.documentElement.appendChild(overlay.host);
      var shown = { host: overlay.host, badge: overlay.badge, target: target, provider: provider, version: version,
        hasActions: !!actions, rect: null, frame: null, forcePlace: false,
        collisionRecheck: null, layoutPoll: null, pollTicks: 0, probedStableRect: false };
      highlight = shown;
      if (typeof env.ResizeObserver === 'function') {
        shown.resizeObserver = new env.ResizeObserver(guarded(scheduleForcedPlace));
        shown.resizeObserver.observe(target);
        if (doc.body) shown.resizeObserver.observe(doc.body);
      }
      if (doc.body && typeof env.MutationObserver === 'function') {
        shown.mutationObserver = new env.MutationObserver(guarded(function (records) {
          if (highlight !== shown || !records.some(affectsLayout)) return;
          // Allow one extra window for delayed shifts after a mutation at this position.
          // Stable mutations may coalesce into frames, but cannot keep the poll alive.
          if (shown.layoutPoll == null && !shown.probedStableRect) {
            shown.probedStableRect = true;
            startLayoutPoll(shown);
          }
          scheduleCollisionRecheck(shown);
          schedulePlace(false);
        }));
        shown.mutationObserver.observe(doc.body, { childList: true, subtree: true, attributes: true });
      }
      place(true);
      startLayoutPoll(shown);
      return true;
    }
    function findWithRetries(provider, version, attempt) {
      if (!alive() || enabled !== true || revision !== version) return;
      if (show(provider, version) || attempt >= FIND_RETRY_MS.length) return;
      env.setTimeout(function () { findWithRetries(provider, version, attempt + 1); }, FIND_RETRY_MS[attempt]);
    }
    function render() {
      var version = ++revision;
      var provider = unconfirmed ? unconfirmed.provider : remembered;
      if (provider && provider !== 'password') findWithRetries(provider, version, 0);
      else clearHighlight();
    }
    function turnOff() {
      enabled = false;
      remembered = null;
      unconfirmed = null;
      actionInFlight = false;
      ++revision;
      clearHighlight();
    }
    function applyView(response) {
      if (response.enabled === false) {
        turnOff();
        return;
      }
      enabled = true;
      var host = httpsHost(loc.href);
      // Check the exact-host scope again before drawing anything in the page's DOM.
      remembered = responseForPage(response, loc.href).provider || null;
      var observation = response.unconfirmed;
      unconfirmed = observation && observation.host === host && isProvider(observation.provider) ? observation : null;
      render();
    }
    function actOnObservation(action, observation, version) {
      if (!alive() || revision !== version || actionInFlight) return;
      actionInFlight = true;
      send({ type: 'actOnSocialSignIn', pageUrl: loc.href, action: action, observation: observation }, function (response) {
        if (!alive() || revision !== version) return;
        actionInFlight = false;
        if (!response || (response.type === 'error' && response.message === 'invalid_request')) {
          // No answer, or the worker refused the observation (dismissed or changed elsewhere):
          // stop offering it and ask for the current view.
          unconfirmed = null;
          render();
          // Keep the search for the last confirmed ring valid until a usable view replaces it.
          lookUp(true);
          return;
        }
        if (response.type === 'socialSignIn' && response.enabled === false) {
          turnOff();
        } else if (action === 'confirm') {
          if (response.type === 'queued') {
            remembered = observation.provider;
            unconfirmed = null;
            render();
          } else if (response.type === 'socialSignIn' && response.enabled === true
              && responseForPage(response, loc.href).provider === observation.provider) {
            applyView(response);
          }
        } else if (response.type === 'socialSignIn' && response.enabled === true) {
          applyView(response);
        } else if (response.type === 'locked' || response.type === 'pairingRequired'
            || (response.type === 'error' && response.message)) {
          // Native lookup failures happen after the local dismissal. Keep the last known method.
          unconfirmed = null;
          render();
        }
      });
    }
    // keepSearch: reuse the current revision, so a ring search already running survives an
    // empty or failed reply; a usable reply re-renders and supersedes it.
    function lookUp(keepSearch) {
      var version = keepSearch ? revision : ++revision;
      actionInFlight = false;
      send({ type: 'getSocialSignIn', url: loc.href }, function (response) {
        if (!alive() || revision !== version || !response || response.type !== 'socialSignIn') return;
        applyView(response);
      });
    }
    function context() {
      return { pageUrl: loc.href, enabled: enabled === true, pointer: lastPointer, now: now() };
    }
    // The page's last trusted pointer event, for the provider-frame heuristic: pointer events
    // over a cross-origin frame never reach this document, so this is where the pointer was just
    // before it entered the frame. Scripts cannot synthesize trusted pointer events.
    function notePointer(event) {
      if (!event || event.isTrusted !== true) return;
      lastPointer = highlight && event.target === highlight.host
        ? null : { x: event.clientX, y: event.clientY, at: now() };
    }
    function onClick(event) {
      // Closed-shadow clicks retarget to our host at the document's capture listener.
      if (enabled !== true || (highlight && event.target === highlight.host)) return;
      var clickContext = context();
      var message = recordMessageForClick(event, clickContext);
      if (!message) return;
      env.onProviderClick?.(message, clickContext.now);
      send(message);
    }
    function onBlur(event) {
      if (enabled !== true) return;
      send(recordMessageForFrameFocus(event, context(), doc, win.navigator));
    }
    function onSettingChanged(changes, area) {
      if (!alive() || area !== 'local' || !changes || !changes[SETTING_KEY]) return;
      if (changes[SETTING_KEY].newValue === false) {
        turnOff();
      } else if (enabled !== true) {
        enabled = true;
        lookUp();
      }
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      clearHighlight();
      listeners.forEach(function (l) { l[0].removeEventListener(l[1], l[2], l[3]); });
      listeners = [];
      if (env.storageChanged && typeof env.storageChanged.removeListener === 'function') {
        env.storageChanged.removeListener(onSettingChanged);
      }
    }

    on(doc, 'pointermove', notePointer, { capture: true, passive: true });
    on(doc, 'pointerdown', notePointer, { capture: true, passive: true });
    on(doc, 'click', onClick, true);
    on(win, 'blur', onBlur);
    on(win, 'scroll', scheduleForcedPlace, { capture: true, passive: true });
    on(win, 'resize', scheduleForcedPlace, { passive: true });
    if (env.storageChanged && typeof env.storageChanged.addListener === 'function') {
      env.storageChanged.addListener(onSettingChanged);
    }
    var begin = function (stored) {
      if (!alive() || revision !== 0) return;
      // The cached value only decides until the lookup answers.
      enabled = stored !== false;
      lookUp();
    };
    if (!env.storage || typeof env.storage.get !== 'function') begin(undefined);
    else env.storage.get([SETTING_KEY], function (stored) { begin(stored ? stored[SETTING_KEY] : undefined); });

    return {
      stop: stop,
      refresh: guarded(function () { if (enabled === true) lookUp(); }),
      snapshot: function () {
        return { enabled: enabled, remembered: remembered, ringed: highlight ? highlight.target : null, stopped: stopped };
      }
    };
  }

  // ---- queued confirmations (the service worker) -------------------------------------------
  // One confirmation per origin in each tab or the toolbar popup. The URL and observation travel together so
  // the worker can recheck the same authorization before sending the queued write.
  function pendingKey(tabId, pageUrl) {
    return String(tabId) + '|' + new URL(pageUrl).origin;
  }

  function validatedPending(record, now) {
    if (!record || typeof record.pageUrl !== 'string' || !isHttpsUrl(record.pageUrl)
        || !Number.isFinite(record.at) || record.at < 0 || record.at > now || now - record.at >= PENDING_TTL_MS
        || (record.entryId !== undefined && (typeof record.entryId !== 'string' || !record.entryId))) return null;
    var observation = record.observation;
    if (!observation || !isProvider(observation.provider) || !Number.isFinite(observation.firstSeen)
        || !Number.isFinite(observation.lastSeen) || observation.firstSeen < 0
        || observation.firstSeen > observation.lastSeen) return null;
    var pending = {
      pageUrl: record.pageUrl,
      observation: { provider: observation.provider, firstSeen: observation.firstSeen, lastSeen: observation.lastSeen,
        ...(isClickId(observation.clickId) && { clickId: observation.clickId }) },
      at: record.at
    };
    if (record.entryId !== undefined) pending.entryId = record.entryId;
    return pending;
  }

  function prunePending(records, now) {
    if (!records || typeof records !== 'object') return {};
    var live = [];
    Object.entries(records).forEach(function (entry) {
      var record = validatedPending(entry[1], now);
      if (record) live.push([entry[0], record]);
    });
    return Object.fromEntries(live);
  }

  function addPending(records, tabId, pageUrl, observation, now, entryId) {
    var next = prunePending(records, now);
    var record = validatedPending({ pageUrl: pageUrl, observation: observation, at: now, entryId: entryId }, now);
    if (record) next[pendingKey(tabId, pageUrl)] = record;
    return next;
  }

  function samePending(a, b) {
    return !!a && !!b && a.pageUrl === b.pageUrl && a.at === b.at && a.entryId === b.entryId
      && sameObservation(a.observation, b.observation);
  }

  // What a lock state change (`locked` / `unlocked`, `null` before the first answer since the
  // service worker started) does to the pending queue: an unlock flushes it, a lock clears it,
  // anything else keeps it. The bridge exposes no vault identity, so a lock ends the queue's life.
  function queueActionForLockChange(previous, next) {
    if (next === 'unlocked' && previous !== 'unlocked') return 'flush';
    if (next === 'locked' && previous === 'unlocked') return 'clear';
    return 'keep';
  }

  return {
    PROVIDERS: PROVIDERS,
    PROVIDER_NAMES: PROVIDER_NAMES,
    PROVIDER_COLORS: PROVIDER_COLORS,
    buildProviderMark: buildProviderMark,
    PENDING_TTL_MS: PENDING_TTL_MS,
    RING_COLOR: RING_COLOR,
    isProvider: isProvider,
    isCredentialMethod: isCredentialMethod,
    isHttpsUrl: isHttpsUrl,
    httpsHost: httpsHost,
    isCanonicalHttpsHost: isCanonicalHttpsHost,
    isClickId: isClickId,
    SAVE_CARD_CLICK_MS: SAVE_CARD_CLICK_MS,
    matchesSaveCardTrigger: matchesSaveCardTrigger,
    responseForPage: responseForPage,
    pruneUnconfirmed: pruneUnconfirmed,
    addUnconfirmed: addUnconfirmed,
    sameObservation: sameObservation,
    providerFromText: providerFromText,
    providerFromHref: providerFromHref,
    providerFromMarkers: providerFromMarkers,
    providerFromFrameSrc: providerFromFrameSrc,
    pointerWasOver: pointerWasOver,
    FRAME_POINTER_WINDOW_MS: FRAME_POINTER_WINDOW_MS,
    FRAME_POINTER_SLOP_PX: FRAME_POINTER_SLOP_PX,
    detect: detect,
    providerForClickTarget: providerForClickTarget,
    recordMessageForClick: recordMessageForClick,
    recordMessageForFrameFocus: recordMessageForFrameFocus,
    findProviderButtons: findProviderButtons,
    highlightBox: highlightBox,
    buildHighlight: buildHighlight,
    placeHighlight: placeHighlight,
    SETTING_KEY: SETTING_KEY,
    startPage: startPage,
    prunePending: prunePending,
    addPending: addPending,
    samePending: samePending,
    queueActionForLockChange: queueActionForLockChange
  };
})();

if (typeof module !== 'undefined') module.exports = mypassSocialSignIn;
