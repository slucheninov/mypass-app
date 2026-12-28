// The toolbar authorizes one choice for a snapshot of specific browser documents.
// All state is local to this worker lifetime. Probes carry no vault information.
const mypassHostedCardWorker = (() => {
  const APPROVAL_MS = 60_000;
  const DELIVERY_MS = 3_000;
  const MAX_FRAMES = 48;
  const MAX_POPUPS = 16;
  const fieldKinds = new Set(['number', 'holder', 'expiry', 'expMonth', 'expYear', 'cvc']);
  const unavailable = { type: 'error', code: 'card_unavailable' };

  function originOf(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.origin : null;
    } catch {
      return null;
    }
  }

  function frameChain(frames, frameId) {
    const chain = [];
    const seen = new Set();
    while (!seen.has(frameId)) {
      seen.add(frameId);
      const frame = frames.get(frameId);
      const origin = originOf(frame?.url);
      if (!origin || !frame.documentId || frame.documentLifecycle !== 'active' || frame.errorOccurred
        || frame.frameType !== (frameId === 0 ? 'outermost_frame' : 'sub_frame')) return null;
      chain.push({ frameId, documentId: frame.documentId, origin, url: frame.url });
      if (frameId === 0) return chain;
      const parent = frames.get(frame.parentFrameId);
      if (!frame.parentDocumentId || parent?.documentId !== frame.parentDocumentId) return null;
      frameId = frame.parentFrameId;
    }
    return null;
  }

  function sameChain(before, after) {
    return after?.length === before.length && before.every((frame, i) =>
      frame.frameId === after[i].frameId && frame.documentId === after[i].documentId
      && frame.url === after[i].url && frame.origin === after[i].origin);
  }

  function groupTargets(targets, makeId) {
    const groups = [];
    const siblings = new Map();
    for (const target of targets) {
      if (target.kinds.length > 1) {
        groups.push({ id: makeId(), targets: [target] });
        continue;
      }
      const key = JSON.stringify([target.chain[0].origin, target.chain[1].documentId]);
      if (!siblings.has(key)) siblings.set(key, []);
      siblings.get(key).push(target);
    }
    for (const peerGroup of siblings.values()) {
      // Repeated kinds are ambiguous. Offer each recipient frame separately.
      const unique = new Set(peerGroup.map(({ kinds }) => kinds[0])).size === peerGroup.length;
      if (unique && peerGroup.some(({ kinds }) => kinds[0] === 'number')) {
        groups.push({ id: makeId(), targets: peerGroup });
      } else {
        for (const target of peerGroup) groups.push({ id: makeId(), targets: [target] });
      }
    }
    return groups;
  }

  function valuesFor(kinds, card) {
    const values = {};
    for (const kind of kinds) {
      if (kind === 'number' && card.number) values.number = card.number;
      if (kind === 'holder' && card.holder) values.holder = card.holder;
      if (kind === 'cvc' && card.cvv) values.cvc = card.cvv;
      if (kind === 'expMonth' && card.expiryMonth) values.expMonth = card.expiryMonth;
      if (kind === 'expYear' && card.expiryYear) values.expYear = card.expiryYear;
      if (kind === 'expiry') {
        if (card.expiryMonth && card.expiryYear) values.expiry = { month: card.expiryMonth, year: card.expiryYear };
        else if (card.expiry) values.expiry = { text: card.expiry };
      }
    }
    return values;
  }

  function create({ activeTab, framesFor, send, enabled, revision, list, resolve, stillAuthorized,
    makeId = () => crypto.randomUUID(), now = Date.now, elapsed = () => performance.timeOrigin + performance.now() }) {
    const prepared = new Map();
    const inFlight = new Set();
    const deadline = (ms) => ({ wall: now() + ms, monotonic: elapsed() + ms });
    const before = (end) => now() < end.wall && elapsed() < end.monotonic;
    const current = (record) => before(record.end) && record.revision === revision() && !record.revoked;
    const request = (tabId, chain, message) => {
      const [{ frameId, documentId, origin }, ...ancestors] = chain;
      return send(tabId, { ...message, origin, ancestors: ancestors.map(frame => frame.origin) },
        { frameId, documentId }).catch(() => null);
    };

    async function tabFrames(tab) {
      const frames = await framesFor(tab.id);
      if (!Array.isArray(frames) || frames.length > MAX_FRAMES) return new Map();
      return new Map(frames.map(frame => [frame.frameId, frame]));
    }

    async function targetIsLive(record) {
      const tab = await activeTab(record.tab.id);
      if (!tab || tab.id !== record.tab.id || tab.windowId !== record.tab.windowId) return false;
      const frames = await tabFrames(tab);
      return current(record) && record.targets.every(({ chain }) =>
        sameChain(chain, frameChain(frames, chain[0].frameId)));
    }

    function revoke(tabId, frameId) {
      const belongs = record => (tabId === undefined || record.tab.id === tabId)
        && (frameId === undefined || record.targets.some(target => target.chain.some(frame => frame.frameId === frameId)));
      for (const [popup, record] of prepared) {
        if (belongs(record)) {
          record.revoked = true;
          prepared.delete(popup);
        }
      }
      for (const record of inFlight) if (belongs(record)) cancel(record);
    }

    function cancel(record) {
      if (record.revoked) return;
      record.revoked = true;
      // Only a previously chosen recipient receives a cancellation, never a discovery probe.
      for (const { chain, ticket } of record.targets) {
        void request(record.tab.id, chain, { type: 'hostedCardCancel', ticket });
      }
    }

    function disconnect(popup) {
      prepared.delete(popup);
      for (const record of inFlight) if (record.popup === popup) cancel(record);
    }

    async function prepare(popup, tabId, open = () => true) {
      const tab = await activeTab(tabId);
      if (!tab || !open()) return unavailable;
      const frames = await tabFrames(tab);
      const top = frameChain(frames, 0)?.[0];
      if (!top || !open()) return unavailable;
      const end = deadline(APPROVAL_MS);
      const generation = revision();
      const chains = [...frames.keys()].filter(id => id > 0).map(id => frameChain(frames, id))
        .filter(chain => chain && chain[0].origin !== top.origin);
      const found = await Promise.all(chains.map(async (chain) => {
        const ticket = makeId();
        const reply = await request(tab.id, chain, { type: 'hostedCardProbe', ticket, end });
        const kinds = reply?.kinds;
        return Array.isArray(kinds) && kinds.length && new Set(kinds).size === kinds.length
          && kinds.every(kind => fieldKinds.has(kind)) && (kinds.length === 1 || kinds.includes('number'))
          ? { chain, ticket, kinds } : null;
      }));
      const targets = found.filter(Boolean);
      if (!targets.length) return unavailable;
      const record = { popup, tab, targets, end, revision: generation, top, token: makeId() };
      if (!await targetIsLive(record) || !await enabled() || !current(record) || !open()) return unavailable;
      const reply = await list(top.url);
      if (reply?.type !== 'cardList') return reply || unavailable;
      if (!current(record) || !await targetIsLive(record) || !open()) return unavailable;
      record.groups = groupTargets(targets, makeId);
      record.ids = new Set(reply.cards.map(({ id }) => id));
      if (prepared.size >= MAX_POPUPS) prepared.delete(prepared.keys().next().value);
      prepared.set(popup, record);
      return { type: 'hostedCardChoices', token: record.token, topHost: new URL(top.origin).host,
        groups: record.groups.map(({ id, targets: group }) => ({
          id, recipient: new URL(group[0].chain[0].origin).host, frames: group.length,
          // The same recipient inside another site's frame may be charging for that site.
          via: [...new Set(group[0].chain.slice(1, -1).map(({ origin }) => origin))]
            .filter(origin => origin !== top.origin && origin !== group[0].chain[0].origin)
            .map(origin => new URL(origin).host),
          kinds: group.flatMap(({ kinds }) => kinds),
        })), cards: reply.cards };
    }

    async function fill(popup, { token, groupId, id }) {
      const approval = prepared.get(popup);
      const group = approval?.groups.find(candidate => candidate.id === groupId);
      if (!approval || approval.token !== token || !group || !approval.ids.has(id)) return unavailable;
      prepared.delete(popup); // Consume before the first await, including failed writes.
      const record = { ...approval, targets: group.targets };
      if (!current(record) || inFlight.size >= MAX_POPUPS) return unavailable;
      inFlight.add(record);
      try {
        if (!await targetIsLive(record) || !await enabled() || !current(record)) return unavailable;
        const end = deadline(DELIVERY_MS);
        const reply = await resolve(id, record.top.url);
        if (reply?.type !== 'card') return reply || unavailable;
        if (!current(record) || !before(end)) return unavailable;
        const readiness = await Promise.all(record.targets.map(({ chain, ticket }) =>
          request(record.tab.id, chain, { type: 'hostedCardCheck', ticket, end })));
        if (!readiness.every(reply => reply?.ready === true) || !current(record) || !before(end)) return unavailable;
        // Reconfirm the exact incarnation-qualified id using the bridge's live card list.
        const confirmed = await stillAuthorized(id, record.top.url);
        const [live, on] = await Promise.all([targetIsLive(record), enabled()]);
        if (!confirmed || !live || !on || !current(record) || !before(end)) return unavailable;
        const results = await Promise.all(record.targets.map(({ chain, ticket, kinds }) => {
          const values = valuesFor(kinds, reply.card);
          if (!Object.keys(values).length) return null;
          return request(record.tab.id, chain, { type: 'hostedCardWrite', ticket, end, values });
        }));
        return results.some(result => result?.written > 0) ? { type: 'hostedCardFilled' } : unavailable;
      } finally {
        inFlight.delete(record);
      }
    }

    function activated({ tabId, windowId }) {
      for (const record of [...prepared.values(), ...inFlight]) {
        if (record.tab.windowId === windowId && record.tab.id !== tabId) revoke(record.tab.id);
      }
    }
    return { prepare, fill, revoke, activated, disconnect };
  }

  return { create };
})();
if (typeof module !== 'undefined') module.exports = mypassHostedCardWorker;
