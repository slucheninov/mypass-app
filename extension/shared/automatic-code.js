// The one-time code of the step after a login that the user filled from MyPass.
//
// `createStore` is the worker's side: for one tab it remembers that such a fill happened, as the
// opaque handle the bridge issued with that login, for WINDOW_MS and one use, in memory only. It
// never holds a code or a secret. The bridge decides whether the handle still names a login of the
// unlocked vault that matches the new page.
//
// `createPage` is the page's side: it finds a field that is certainly for an authenticator code
// and empty, asks the worker once per field, and checks everything again before it writes.
//
// One var bag, like the other shared scripts: the worker and content.js both load this file.
var mypassAutomaticCode = (() => {
  // A code step follows the password within seconds, plus a captcha or a slow redirect. Two minutes
  // cover that, and a tab left on a sign-in page is not filled when somebody returns to it later.
  const WINDOW_MS = 120000;

  function httpsUrl(raw) {
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' ? url : null;
    } catch {
      return null;
    }
  }

  // `enabled()` resolves to the user's setting and must resolve to false when it cannot be read.
  // `sameSite(hostA, hostB)` is a prefilter; the bridge matches the page through the Public Suffix List.
  function createStore({ enabled, sameSite, now = () => Date.now() }) {
    const issued = new WeakMap();
    const armed = new Map();
    const filling = new Map();
    let revision = 0;
    const maxTabs = 128;

    // Takes the handle out of a native reply before it can reach any renderer.
    function adopt(response, requestedRevision = revision) {
      if (!response || !Object.hasOwn(response, 'totpHandle')) return;
      const handle = response.totpHandle;
      delete response.totpHandle;
      if (requestedRevision === revision && response.type === 'credential'
        && typeof handle === 'string' && handle && handle.length <= 256) {
        issued.set(response, { handle, revision, expiresAt: now() + WINDOW_MS });
      }
    }

    function forget(response) {
      if (response) issued.delete(response);
    }

    function beginFill(tabId, frameId) {
      revokeTab(tabId);
      if (filling.size >= maxTabs) filling.delete(filling.keys().next().value);
      const delivery = { frameId };
      filling.set(tabId, delivery);
      return () => {
        if (filling.get(tabId) !== delivery) return false;
        filling.delete(tabId);
        return true;
      };
    }

    function arm(tabId, response, pageUrl, frameId = 0) {
      revokeTab(tabId);
      const entry = issued.get(response);
      forget(response);
      const page = httpsUrl(pageUrl);
      if (!entry || entry.revision !== revision || now() >= entry.expiresAt || !page || !Number.isInteger(tabId)) {
        return Promise.resolve(false);
      }
      if (armed.size >= maxTabs) revokeTab(armed.keys().next().value);
      const record = { ...entry, host: page.hostname, frameId, claim: null };
      armed.set(tabId, record);
      record.ready = Promise.resolve().then(enabled).catch(() => false).then((on) => {
        if (on === true && armed.get(tabId) === record) return true;
        if (armed.get(tabId) === record) revokeTab(tabId);
        return false;
      });
      return record.ready;
    }

    async function reserve(tabId, pageUrl, frameId = 0) {
      const record = armed.get(tabId);
      if (!record || record.claim || record.frameId !== frameId) return null;
      const page = httpsUrl(pageUrl);
      if (now() >= record.expiresAt || !page || !sameSite(record.host, page.hostname)) {
        revokeTab(tabId);
        return null;
      }
      const claim = {
        handle: record.handle,
        current: () => armed.get(tabId) === record && now() < record.expiresAt,
        finish: () => { if (armed.get(tabId) === record) revokeTab(tabId); },
      };
      record.claim = claim;
      if (await record.ready && claim.current()) return claim;
      claim.finish();
      return null;
    }

    function revokeTab(tabId) {
      armed.delete(tabId);
      filling.delete(tabId);
    }

    function navigated(tabId, url, frameId = 0) {
      if (frameId === 0 || filling.get(tabId)?.frameId === frameId) filling.delete(tabId);
      const record = armed.get(tabId);
      if (!record || (frameId !== 0 && frameId !== record.frameId)) return;
      const page = httpsUrl(url);
      if (record.claim || (frameId === 0 && record.frameId !== 0) || !page
        || !sameSite(record.host, page.hostname) || now() >= record.expiresAt) revokeTab(tabId);
    }

    function clear() {
      revision += 1;
      armed.clear();
      filling.clear();
    }

    return { adopt, forget, beginFill, arm, reserve, revokeTab, navigated, clear, revision: () => revision };
  }

  // A code sent to the user is not the authenticator code MyPass holds.
  const SENT_CODE = new RegExp('(?:^| )(?:sms|text message|texted|e ?mail(?:ed)?|(?:we|we ve|have) sent|sent (?:you|to)'
    + '|gesendet|geschickt|\u043d\u0430\u0434\u0456\u0441\u043b\\p{L}*|\u043e\u0442\u043f\u0440\u0430\u0432\\p{L}*|\u043f\u043e\u0448\u0442\\p{L}*|\u043f\u043e\u0447\u0442\\p{L}*'
    + '|\u0441\u043c\u0441)(?= |$)', 'u');
  const OTHER_CODE = /(?:^| )(?:backup|recovery|coupon|promo(?:tional)?|discount|gift|voucher|invite|invitation|referral|activation|wiederherstellungs\p{L}*|gutschein\p{L}*|\u0440\u0435\u0437\u0435\u0440\u0432\p{L}*|\u0432\u0456\u0434\u043d\u043e\u0432\p{L}*|\u0432\u043e\u0441\u0441\u0442\u0430\u043d\u043e\u0432\p{L}*|\u043f\u0440\u043e\u043c\u043e\p{L}*)(?= |$)/u;
  const CONTEXT_LEVELS = 5;
  const CONTEXT_MAX = 400;
  const MAX_ASKED = 64;

  function plain(value) {
    return String(value || '').normalize('NFKC').replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // A label or fieldset that is about other controls than the field ("Backup code" beside it).
  function namesOther(node, field) {
    if (node.tagName !== 'LABEL' && node.tagName !== 'FIELDSET') return false;
    const target = node.tagName === 'LABEL' && node.getAttribute('for');
    const controls = target ? [field.ownerDocument.getElementById(target)].filter(Boolean)
      : Array.from(node.querySelectorAll('input, select, textarea'));
    return controls.length > 0 && !controls.includes(field);
  }

  // The words around a field without those of other fields and of links and buttons ("Get an SMS
  // instead").
  function wordsOf(node, field) {
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1 || ['A', 'BUTTON', 'SCRIPT', 'STYLE', 'TEMPLATE', 'SELECT', 'TEXTAREA'].includes(node.tagName)
      || node.hidden || node.getAttribute('role') === 'button' || namesOther(node, field)) return '';
    return Array.from(node.childNodes || [], (child) => wordsOf(child, field)).join(' ');
  }

  function contextOf(node) {
    let context = '';
    for (let level = 0, parent = node.parentElement; parent && level < CONTEXT_LEVELS; level += 1, parent = parent.parentElement) {
      if (parent.tagName === 'BODY' || parent.tagName === 'HTML') break;
      const text = plain(wordsOf(parent, node));
      if (text.length > CONTEXT_MAX) break;
      context = text;
    }
    return context;
  }

  // The page's one field, or first box of a split code, that is empty and certainly takes an
  // authenticator code. Null when there is none or more than one.
  function findTarget(roots, modules) {
    const candidates = (Array.isArray(roots) ? roots : [roots]).flatMap((root) => candidatesInRoot(root, modules));
    if (candidates.length !== 1) return null;
    const [target] = candidates;
    if (target.nodes.some((node) => node.value !== '' || !modules.formDetection.isControlOnPage(node))) return null;
    const context = [...target.nodes.flatMap((node) => modules.formDetection.controlHints(node)).map(plain),
      contextOf(target.input)].join(' ');
    return OTHER_CODE.test(context) || SENT_CODE.test(context) ? null : target;
  }

  function candidatesInRoot(document, { formDetection, otpBoxes }) {
    const cardNodes = formDetection.checkoutCardNodes(document);
    const groups = otpBoxes.find(document, { cardNodes });
    const boxes = new Set(groups.flatMap(({ nodes }) => nodes));
    const candidates = groups.map(({ nodes }) => ({ input: nodes[0], nodes }));
    for (const input of document.querySelectorAll('input')) {
      if (boxes.has(input) || cardNodes.has(input) || !['text', 'tel', 'number'].includes(input.type) || otpBoxes.isSingle(input)
        || !otpBoxes.isWritable(input)) continue;
      const token = (input.getAttribute('autocomplete') || '').trim().toLowerCase().split(/\s+/).pop();
      const own = [...formDetection.controlHints(input), input.getAttribute('placeholder')];
      const verdict = otpBoxes.verdict(own);
      if (verdict === 'other' || (token !== 'one-time-code' && (verdict !== 'code' || !['', 'off', 'on'].includes(token)))) continue;
      candidates.push({ input, nodes: [input] });
    }
    return candidates;
  }

  // `find()` is findTarget for this document, `write(input, code, stillCurrent)` the shared code
  // writer, `send(message, callback)` the worker, and `enabled()` the setting and frame checks.
  function createPage({ document, location, enabled, find, write, send, now = () => Date.now(),
    schedule = (run, delay) => setTimeout(run, delay) }) {
    const Observer = document.defaultView?.MutationObserver;
    let asked = new WeakSet();
    const edited = new WeakSet();
    let generation = 0;
    let count = 0;
    let watching = null;
    let queued = false;
    let disposed = false;

    function busyElsewhere(nodes) {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return !!active && !nodes.includes(active) && (['INPUT', 'TEXTAREA'].includes(active.tagName) || active.isContentEditable === true)
        && !!(active.value || active.isContentEditable);
    }

    function usable(url) {
      return !disposed && location.href === url && document.visibilityState !== 'hidden' && enabled();
    }

    function sweep() {
      const url = location.href;
      if (!usable(url) || count >= MAX_ASKED) return;
      const target = find();
      if (!target || target.nodes.some((node) => asked.has(node) || edited.has(node)) || busyElsewhere(target.nodes)) return;
      const attempt = generation;
      count += 1;
      for (const node of target.nodes) asked.add(node);
      send({ type: 'claimAutomaticCode' }, (reply) => {
        if (attempt !== generation || reply?.type !== 'automaticCode' || typeof reply.code !== 'string' || !usable(url)) return;
        const live = find();
        if (!live || live.input !== target.input || live.nodes.length !== target.nodes.length
          || live.nodes.some((node, index) => node !== target.nodes[index] || edited.has(node)) || busyElsewhere(live.nodes)) return;
        const limit = Number(live.input.getAttribute('maxlength')) || Infinity;
        if (live.nodes.length === 1 && reply.code.length > limit) return;
        void write(live.input, reply.code, () => attempt === generation && usable(url), { automatic: true });
      });
    }

    function sweepSoon() {
      if (queued) return;
      queued = true;
      schedule(() => { queued = false; sweep(); }, 100);
    }

    // A login was filled here. The code step may be in this document and appear by a class or style
    // change alone, so watch for that until the window ends. `written` already holds the code.
    function noteLoginFill(written) {
      generation += 1;
      asked = new WeakSet(written ? [written] : []);
      count = 0;
      watching?.disconnect();
      if (!Observer || !document.documentElement) return;
      const until = now() + WINDOW_MS;
      const observer = watching = new Observer(() => {
        if (now() < until) sweepSoon();
        else observer.disconnect();
      });
      observer.observe(document.documentElement, { subtree: true, attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'inert', 'disabled', 'readonly', 'aria-hidden'] });
    }

    // A field the user typed in is the user's, also after they emptied it.
    function noteEdit(event) {
      const node = event.composedPath?.()[0] || event.target;
      if (event.isTrusted && node?.tagName === 'INPUT') {
        edited.add(node);
        generation += 1;
      }
    }

    function dispose() {
      disposed = true;
      watching?.disconnect();
    }

    return { sweep, sweepSoon, noteLoginFill, noteEdit, dispose };
  }

  return { WINDOW_MS, createStore, createPage, findTarget };
})();

if (typeof module !== 'undefined') module.exports = mypassAutomaticCode;
