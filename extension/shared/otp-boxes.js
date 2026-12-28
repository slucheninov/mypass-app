// One-time codes split over single-character boxes ("[1][2][3] [4][5][6]"): which controls form one
// code, and writing a code into them one character per box.
//
// A run of 4 to 8 single-character inputs next to each other is not yet a code: split card numbers,
// dates, postcodes, PINs and card codes look the same. A run counts only with positive evidence,
// an autocomplete=one-time-code token or words that name a one-time code, read from the boxes
// outwards; a word that names one of the others at the same distance or closer wins.
var mypassOtpBoxes = (() => {
  const formDetection = () => typeof require === 'function' ? require('./form-detection.js') : mypassFormDetection;

  const MIN_BOXES = 4;
  const MAX_BOXES = 8;
  const MAX_BOX_DEPTH = 4;
  const CONTEXT_LEVELS = 5;
  const CONTEXT_TEXT_MAX = 300;
  const BOX_TYPES = new Set(['text', 'tel', 'number', 'password']);
  const OTHER_TOKEN = /^(?:cc-.*|bday.*|postal-code|tel.*|username|email|current-password|new-password)$/;
  const words = (alternatives) => new RegExp('(?:^| )(?:' + alternatives + ')(?= |$)', 'g');
  // Read before NOT_CODE_WORDS and removed from the text, so "one-time PIN" and
  // "Einmalpasswort" are codes while "PIN" and "Passwort" are not.
  const CODE_WORDS = words([
    'one ?time(?: security| verification)?(?: code| password| passcode| pin)?', 'otp\\d*', 'totp\\d*', '2fa', 'mfa',
    'two ?(?:factor|step)(?: \\w+)?', '2 ?(?:factor|step)(?: \\w+)?',
    'verification (?:code|pin)', 'verify code', 'auth(?:entication|enticator)?(?: app)? code', 'authenticator(?: app)?',
    'sms code', 'login code', 'sign ?in code', 'confirmation code', '\\d (?:digit|character) (?:security )?code',
    'code (?:from|in) your authenticat(?:or|ion)(?: app)?', 'code we (?:sent|texted|emailed)',
    'einmal ?(?:code|passwort|kennwort|pin)', 'bestätigungscode', 'verifizierungscode', 'authentifizierungscode',
    'zwei ?faktor(?: \\w+)?', '\\d stelligen? code',
    '\u043a\u043e\u0434 \u043f\u0456\u0434\u0442\u0432\u0435\u0440\u0434\u0436\u0435\u043d\u043d\u044f', '\u043a\u043e\u0434 (?:\u0430\u0432\u0442\u0435\u043d\u0442\u0438\u0444\u0456\u043a\u0430\u0446\u0456\u0457|\u0430\u0443\u0442\u0435\u043d\u0442\u0438\u0444\u0456\u043a\u0430\u0446\u0456\u0457)',
    '\u043e\u0434\u043d\u043e\u0440\u0430\u0437\u043e\u0432\u0438\u0439(?: \u043a\u043e\u0434| \u043f\u0430\u0440\u043e\u043b\u044c)?',
    '\u043a\u043e\u0434 (?:\u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043d\u0438\u044f|\u0430\u0443\u0442\u0435\u043d\u0442\u0438\u0444\u0438\u043a\u0430\u0446\u0438\u0438)', '\u043e\u0434\u043d\u043e\u0440\u0430\u0437\u043e\u0432\u044b\u0439(?: \u043a\u043e\u0434| \u043f\u0430\u0440\u043e\u043b\u044c)?',
  ].join('|'));
  const NOT_CODE_WORDS = words([
    'pin\\d*', 'pin ?code', 'puk', 'card ?(?:number|no)?', 'cc\\d*', 'pan\\d*', 'cvc2?', 'cvv2?', 'csc', 'iban', 'account number', 'sort ?code',
    'zip(?: code|code)?', 'post(?:al)? ?code', 'date', 'birth ?(?:day|date)?', 'dob', 'expir(?:y|es|ation)', 'mm', 'dd', 'yy(?:yy)?',
    'gift', 'voucher', 'coupon', 'promo', 'serial', 'licen[cs]e key', 'phone(?: number)?', 'ssn', 'social security', 'memorable \\w+',
    'kartennummer', 'karte', 'prüf(?:nummer|ziffer)', 'plz', 'postleitzahl', 'datum', 'geburtsdatum', 'geburtstag', 'gutschein\\w*',
    '\u043f\u0456\u043d', '\u043f\u0438\u043d', '\u043a\u0430\u0440\u0442(?:\u043a\u0438|\u043a\u0430|\u0430|\u044b)', '\u0456\u043d\u0434\u0435\u043a\u0441', '\u0438\u043d\u0434\u0435\u043a\u0441', '\u0434\u0430\u0442\u0430',
  ].join('|'));

  function normalized(value) {
    return String(value || '').normalize('NFKC').replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // 'code', 'other' (it names something else) or null (it names neither).
  function verdict(texts) {
    let code = false;
    for (const raw of texts) {
      const text = normalized(raw);
      const rest = text.replace(CODE_WORDS, ' ').replace(/ +/g, ' ');
      if (rest !== text) code = true;
      if (rest.trim() && rest.search(NOT_CODE_WORDS) >= 0) return 'other';
    }
    return code ? 'code' : null;
  }

  function tokens(node) {
    return String(node.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).filter(Boolean);
  }

  function lengthLimit(node) {
    const attribute = node.getAttribute('maxlength');
    return attribute !== null && /^\d+$/.test(attribute) ? Number(attribute) : Infinity;
  }

  function isWritable(node) {
    const detection = formDetection();
    return node.tagName === 'INPUT' && BOX_TYPES.has(node.type) && node.getAttribute('readonly') === null
      && node.readOnly !== true && !detection.isEffectivelyDisabled(node) && detection.isControlShown(node);
  }

  function isSingle(node) {
    if (lengthLimit(node) === 1) return true;
    if (lengthLimit(node) !== Infinity) return false;
    return Number(node.getAttribute('size')) === 1
      || (node.type === 'number' && node.getAttribute('max') === '9')
      || /^\^?(?:\\d|\[0-9\]|\[a-z0-9\]|\[a-za-z0-9\])(?:\{1\})?\$?$/i.test(node.getAttribute('pattern') || '');
  }

  function commonContainer(nodes) {
    let container = nodes[0].parentElement;
    const { nodeContains } = formDetection();
    while (container && !nodes.every((node) => nodeContains(container, node))) container = container.parentElement;
    return container;
  }

  function depthIn(node, container) {
    let depth = 0;
    for (let parent = node.parentElement; parent && parent !== container; parent = parent.parentElement) depth += 1;
    return depth;
  }

  function referencedTexts(node) {
    const texts = [node.getAttribute('aria-label')];
    const scope = node.getRootNode?.() || node.ownerDocument;
    for (const name of ['aria-labelledby', 'aria-describedby']) {
      for (const id of String(node.getAttribute(name) || '').split(/\s+/).filter(Boolean)) {
        texts.push(scope.getElementById?.(id)?.textContent);
      }
    }
    return texts;
  }

  // The words around the boxes, nearest first: the group itself, then the text right before it at
  // each level, up to the first control that is not part of the group.
  function contextVerdict(container) {
    const own = String(container.textContent || '');
    const near = verdict([...referencedTexts(container), own.length <= CONTEXT_TEXT_MAX ? own : '']);
    if (near) return near;
    let node = container;
    for (let level = 0; level < CONTEXT_LEVELS && node && !['BODY', 'HTML'].includes(node.tagName); level += 1) {
      const texts = [];
      let blocked = false;
      for (let sibling = node.previousElementSibling, seen = 0; sibling && seen < 3; sibling = sibling.previousElementSibling, seen += 1) {
        if (['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT'].includes(sibling.tagName)) continue;
        if (['INPUT', 'SELECT', 'TEXTAREA'].includes(sibling.tagName) || sibling.querySelector?.('input, select, textarea')) {
          blocked = true;
          break;
        }
        const text = String(sibling.textContent || '');
        if (text.length <= CONTEXT_TEXT_MAX) texts.push(text);
      }
      node = node.parentElement;
      if (node) texts.push(...referencedTexts(node));
      const found = verdict(texts);
      if (found) return found;
      if (blocked) return null;
    }
    return null;
  }

  function isCode(nodes, container, cardNodes) {
    if (nodes.some((node) => cardNodes.has(node) || tokens(node).some((token) => OTHER_TOKEN.test(token)))) return false;
    const detection = formDetection();
    const own = verdict(nodes.flatMap((node) => [...detection.controlHints(node), ...referencedTexts(node)]));
    const context = contextVerdict(container);
    if (own === 'other' || context === 'other') return false;
    return own === 'code' || context === 'code' || nodes.some((node) => tokens(node).includes('one-time-code'));
  }

  // A first box that takes the whole code when it is pasted there has a longer limit or none. It is a
  // box, and not a separate full code field, when it completes the run to a usual code length.
  function takesPaste(node, following) {
    const count = following + 1;
    const limit = lengthLimit(node);
    return isWritable(node) && tokens(node).includes('one-time-code')
      && (limit === count || (limit === Infinity && [4, 6, 8].includes(count)));
  }

  function find(root, { cardNodes } = {}) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const controls = Array.from(root.querySelectorAll('input, select, textarea'))
      .filter((node) => String(node.type || '').toLowerCase() !== 'hidden');
    if (controls.filter((node) => node.tagName === 'INPUT' && isSingle(node)).length < MIN_BOXES - 1) return [];
    const runs = [];
    let run = null;
    controls.forEach((node, index) => {
      if (node.tagName === 'INPUT' && isSingle(node) && isWritable(node)) {
        if (!run || run.nodes[0].form !== node.form) runs.push(run = { nodes: [], before: controls[index - 1] });
        run.nodes.push(node);
      } else if (formDetection().isControlShown(node)) {
        run = null;
      }
    });
    const groups = [];
    for (const { nodes, before } of runs) {
      if (before && before.form === nodes[0].form && !isSingle(before) && takesPaste(before, nodes.length)) nodes.unshift(before);
      if (nodes.length < MIN_BOXES || nodes.length > MAX_BOXES) continue;
      const container = commonContainer(nodes);
      if (!container || nodes.some((node) => depthIn(node, container) > MAX_BOX_DEPTH)) continue;
      cardNodes ??= formDetection().checkoutCardNodes(root);
      if (isCode(nodes, container, cardNodes)) groups.push({ nodes, container, formElement: nodes[0].form || null });
    }
    return groups;
  }

  function groupOf(doc, input) {
    return find(doc).find(({ nodes }) => nodes.includes(input)) || null;
  }

  // A widget may replace its boxes on every keystroke. The group is the same one while a box
  // survives, otherwise only when it is the page's single group of that size in the same place.
  function current(doc, group) {
    const groups = find(doc).filter(({ nodes }) => nodes.length === group.nodes.length);
    const samePlace = groups.filter((candidate) => candidate.container === group.container
      && candidate.formElement === group.formElement);
    const [candidate] = samePlace;
    if (samePlace.length !== 1 || candidate.nodes.some((node, index) => {
      const originalIndex = group.nodes.indexOf(node);
      return originalIndex !== -1 && originalIndex !== index;
    })) return null;
    return candidate;
  }

  function accepts(node, character) {
    if (/^[0-9]$/.test(character)) return true;
    return node.type !== 'number' && !/^(?:numeric|decimal)$/i.test(node.getAttribute('inputmode') || '');
  }

  function fire(node, view, name, type, init) {
    const Constructor = view?.[name] || view?.Event;
    if (Constructor) node.dispatchEvent(new Constructor(type, { bubbles: true, ...init }));
  }

  function writeCharacter(node, character, stillTarget) {
    const view = node.ownerDocument.defaultView;
    const key = { key: character, cancelable: true, composed: true };
    // Widgets keep the active box from its focus event, so the box has to have the focus.
    node.focus?.({ preventScroll: true });
    if (!stillTarget()) return false;
    fire(node, view, 'KeyboardEvent', 'keydown', key);
    if (!stillTarget()) return false;
    // A widget that handles the key itself has already written the character.
    if (node.value !== character) {
      const setter = Object.getOwnPropertyDescriptor(view?.HTMLInputElement?.prototype || {}, 'value')?.set;
      if (setter) setter.call(node, character);
      else node.value = character;
      fire(node, view, 'InputEvent', 'input', { data: character, inputType: 'insertText', composed: true });
      fire(node, view, 'Event', 'change');
    }
    fire(node, view, 'KeyboardEvent', 'keyup', key);
    return true;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  // Writes `code` one character per box. The boxes are looked up again before every write, because a
  // write runs page code. Resolves to whether the boxes hold the code at the end.
  async function fill(doc, input, code, { stillCurrent = () => true, wait = settle, automatic = false } = {}) {
    const characters = Array.from(String(code || '').replace(/[\s-]/g, ''));
    let group = groupOf(doc, input);
    if (!group || group.nodes.length !== characters.length
      || !group.nodes.every((node, index) => accepts(node, characters[index]))) return false;
    // The second pass only refills boxes that a widget emptied while it moved the focus.
    for (const refill of [false, true]) {
      for (let index = 0; index < characters.length; index += 1) {
        if (!stillCurrent()) return false;
        group = current(doc, group);
        if (!group) return false;
        const node = group.nodes[index];
        if (node.value === characters[index]) continue;
        if (node.value !== '' && automatic) return false;
        if (refill && node.value !== '') continue;
        if (!writeCharacter(node, characters[index], () => stillCurrent() && current(doc, group)?.nodes[index] === node)) return false;
        await wait();
      }
    }
    const written = current(doc, group);
    return !!written && written.nodes.every((node, index) => node.value === characters[index]);
  }

  return { find, groupOf, fill, isSingle, isWritable, verdict };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassOtpBoxes;
}
