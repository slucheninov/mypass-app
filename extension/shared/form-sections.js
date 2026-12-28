// Which fields of one form belong together: a checkout with a shipping and a billing address in the
// same <form> is two sections, and filling an address touches only the section of the chosen field.
//
// A field's section comes from the nearest evidence: its autocomplete section-* and shipping or
// billing tokens, then its own name and label, then the group around it (a fieldset legend, a
// role=group label, the heading before it, the container's id). Fields with no evidence join the
// form's only named section unless they repeat it. Fields that still repeat each other (two unnamed
// address blocks) are split by their containers, else where the sequence starts over.
var mypassFormSections = (() => {
  const formDetection = () => typeof require === 'function' ? require('./form-detection.js') : mypassFormDetection;
  const MAX_LEVELS = 12;
  const MAX_TITLE = 80;
  const HEADINGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LEGEND']);
  const WORDS = {
    shipping: 'shipping|delivery|(?:ship|deliver) to|recipient|liefer\\p{L}*|versand\\p{L}*|empfänger|\u0434\u043e\u0441\u0442\u0430\u0432\\p{L}*|\u043e\u0442\u0440\u0438\u043c\u0443\u0432\u0430\u0447\\p{L}*|\u043f\u043e\u043b\u0443\u0447\u0430\u0442\u0435\u043b\\p{L}*',
    billing: 'billing|bill to|invoice|invoicing|rechnung\\p{L}*|\u043f\u043b\u0430\u0442\u0456\u0436\u043d\\p{L}*|\u043f\u043b\u0430\u0442\u043d\u0438\u043a\\p{L}*|\u0440\u0430\u0445\u0443\u043d\u043a\\p{L}*|\u043f\u043b\u0430\u0442[\u0435\u0451]\u0436\u043d\\p{L}*|\u043f\u043b\u0430\u0442\u0435\u043b\u044c\u0449\u0438\u043a\\p{L}*',
  };
  const PURPOSES = Object.entries(WORDS).map(([purpose, words]) => [purpose, new RegExp('(?:^| )(?:' + words + ')(?= |$)', 'u')]);
  const TITLE = new RegExp('^(?:(?:your|ihre|\u0430\u0434\u0440\u0435\u0441\u0430?) )?(?:' + Object.values(WORDS).join('|')
    + ')(?: (?:address|details|info(?:rmation)?|to|adresse|daten|\u0430\u0434\u0440\u0435\u0441\u0430?))?$', 'u');
  // The kinds whose repetition says that a second address or person begins. A repeated email is as
  // often its confirmation. Both the registration kinds and the address tokens are accepted.
  const REPEATING = new Set(['name', 'givenName', 'familyName', 'addressLine1', 'city', 'region', 'postalCode',
    'given-name', 'family-name', 'street-address', 'address-line1', 'address-level1', 'address-level2', 'postal-code']);

  function plain(value) {
    return String(value || '').normalize('NFKC').replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  function purposeOfText(value) {
    const text = plain(value);
    if (!text || text.length > MAX_TITLE) return '';
    const found = PURPOSES.filter(([, pattern]) => pattern.test(text));
    return found.length === 1 ? found[0][0] : '';
  }

  function holdsControl(node) {
    return ['INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName) || !!node.querySelector?.('input, select, textarea');
  }

  // The nearest heading before `node` among its siblings. Another heading hides the ones before it,
  // so "Contact" after "Billing" ends the billing fields.
  function headingPurpose(node) {
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (holdsControl(sibling)) continue;
      if (HEADINGS.has(sibling.tagName) || attr(sibling, 'role') === 'heading') return purposeOfText(sibling.textContent);
      const inner = sibling.querySelector?.('h1, h2, h3, h4, h5, h6, [role="heading"]');
      if (inner) return purposeOfText(inner.textContent);
      if (TITLE.test(plain(sibling.textContent))) return purposeOfText(sibling.textContent);
    }
    return '';
  }

  function attr(node, name) {
    return typeof node.getAttribute === 'function' ? node.getAttribute(name) || '' : '';
  }

  function containerPurpose(container) {
    const legend = container.tagName === 'FIELDSET' && Array.from(container.children).find((child) => child.tagName === 'LEGEND');
    const texts = [legend ? legend.textContent : '', attr(container, 'aria-label')];
    for (const id of attr(container, 'aria-labelledby').split(/\s+/).filter(Boolean)) {
      texts.push((container.getRootNode?.() || container.ownerDocument).getElementById(id)?.textContent);
    }
    texts.push(attr(container, 'id'));
    return texts.map(purposeOfText).find(Boolean) || '';
  }

  function surroundingPurpose(node) {
    let child = node;
    for (let level = 0; level < MAX_LEVELS; level += 1) {
      const heading = headingPurpose(child);
      if (heading) return heading;
      const parent = child.parentElement;
      if (!parent || ['FORM', 'BODY', 'HTML'].includes(parent.tagName)) return '';
      const own = containerPurpose(parent);
      if (own) return own;
      child = parent;
    }
    return '';
  }

  // The named section of one field as "section-name|purpose", or '' without any evidence.
  function label(node) {
    const tokens = attr(node, 'autocomplete').trim().toLowerCase().split(/\s+/);
    const section = /^section-\S+$/.test(tokens[0]) ? tokens.shift() : '';
    let purpose = ['shipping', 'billing'].includes(tokens[0]) ? tokens[0] : '';
    if (!section && !purpose) {
      const own = [attr(node, 'name'), attr(node, 'id'), ...formDetection().controlLabelHints(node)];
      purpose = own.map(purposeOfText).find(Boolean) || surroundingPurpose(node);
    }
    return section || purpose ? section + '|' + purpose : '';
  }

  function repeats(fields, others) {
    const kinds = new Set(others.map(({ kind }) => kind));
    return new Set(fields.map(({ kind }) => kind).filter((kind) => REPEATING.has(kind) && kinds.has(kind))).size;
  }

  // Fields by the child of their common container they sit in, in document order.
  function byContainer(fields) {
    const { nodeContains } = formDetection();
    let common = fields[0].node.parentElement;
    while (common && !fields.every(({ node }) => nodeContains(common, node))) common = common.parentElement;
    if (!common) return [];
    const blocks = new Map();
    for (const field of fields) {
      let child = field.node;
      while (child.parentElement !== common) child = child.parentElement;
      if (!blocks.has(child)) blocks.set(child, []);
      blocks.get(child).push(field);
    }
    return Array.from(blocks.values());
  }

  // Merges consecutive blocks until one starts over with kinds the current section already has.
  function untilRepeated(blocks) {
    const sections = [];
    for (const block of blocks) {
      const last = sections[sections.length - 1];
      if (last && !repeats(block, last)) last.push(...block);
      else sections.push([...block]);
    }
    return sections;
  }

  function split(fields) {
    const seen = new Map();
    let start = -1;
    fields.forEach(({ kind }, index) => {
      if (start < 0 && REPEATING.has(kind) && seen.has(kind) && seen.get(kind) !== index - 1) start = index;
      seen.set(kind, index);
    });
    if (start < 0) return [fields];
    const blocks = byContainer(fields);
    const contained = untilRepeated(blocks);
    if (blocks.length < fields.length && contained.length > 1
      && contained.every((section) => new Set(section.map(({ kind }) => kind)).size > 1)) return contained;
    // No container tells them apart: a second run counts only when it repeats at least two kinds.
    const [head, tail] = [fields.slice(0, start), fields.slice(start)];
    return repeats(tail, head) >= 2 ? [head, ...split(tail)] : [fields];
  }

  // An unmarked field can share a wrapper with explicitly grouped neighbours. Stop
  // before the form itself, where a mixed checkout no longer provides local evidence.
  function nearbyKey(node, labelled) {
    for (let parent = node.parentElement, level = 0; parent && level < MAX_LEVELS; parent = parent.parentElement, level += 1) {
      if (['FORM', 'BODY', 'HTML'].includes(parent.tagName)) break;
      const keys = new Set(labelled.filter((field) => formDetection().nodeContains(parent, field.node)).map(({ key }) => key));
      if (keys.size > 1) return '';
      if (keys.size === 1) return keys.values().next().value;
    }
    return '';
  }

  // `fields` is one form's `[{ node, kind }]` in document order. Returns a Map from each node to its
  // section key. Keys of named sections are stable; a "#n" suffix numbers unnamed repetitions.
  function assign(fields) {
    const named = new Map();
    const labelled = fields.map((field) => ({ ...field, key: label(field.node) }));
    const known = labelled.filter(({ key }) => key);
    for (const field of labelled) {
      const key = field.key || nearbyKey(field.node, known);
      if (!named.has(key)) named.set(key, []);
      named.get(key).push(field);
    }
    const unnamed = named.get('');
    if (unnamed && named.size === 2) {
      const [key] = Array.from(named.keys()).filter(Boolean);
      if (!repeats(unnamed, named.get(key))) {
        named.set(key, fields);
        named.delete('');
      }
    }
    const keys = new Map();
    for (const [key, members] of named) {
      split(members).forEach((section, index) => {
        for (const { node } of section) keys.set(node, index ? key + '#' + index : key);
      });
    }
    return keys;
  }

  return { assign, label };
})();

if (typeof module !== 'undefined') module.exports = mypassFormSections;
