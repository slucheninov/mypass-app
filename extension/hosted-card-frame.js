// Runs in the isolated world. No DOM UI, bridge access or page messages are needed here.
const mypassHostedCardFrame = (() => {
  const MIN_WIDTH = 24;
  const MIN_HEIGHT = 16;
  const realSize = ({ width, height }) => width >= MIN_WIDTH && height >= MIN_HEIGHT;

  function visibleSample(view, nodes) {
    return new Promise((resolve) => {
      const pending = new Set(nodes);
      if (!pending.size || typeof view.IntersectionObserver !== 'function') { resolve(false); return; }
      let observer;
      const timer = view.setTimeout(() => finish(false), 350);
      function finish(result) {
        view.clearTimeout(timer);
        observer?.disconnect();
        resolve(result);
      }
      try {
        observer = new view.IntersectionObserver(entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting || entry.isVisible !== true
              || !realSize(entry.intersectionRect)) {
              finish(false);
              return;
            }
            pending.delete(entry.target);
          }
          if (!pending.size) finish(true);
        }, { trackVisibility: true, delay: 100, threshold: 0.01 });
        for (const node of pending) observer.observe(node);
      } catch {
        finish(false);
      }
    });
  }

  function create({ view, cardForm, enabled, setValue, sample = visibleSample, now = Date.now,
    elapsed = () => performance.timeOrigin + performance.now() }) {
    const doc = view.document;
    let pending = null;
    view.addEventListener('pagehide', () => { pending = null; });
    const before = end => now() < end?.wall && elapsed() < end?.monotonic;

    function visibleNode(node) {
      if (!node.isConnected) return false;
      const rect = node.getBoundingClientRect();
      return realSize(rect) && rect.right > 0 && rect.bottom > 0
        && rect.left < view.innerWidth && rect.top < view.innerHeight;
    }

    function live({ origin, ancestors }) {
      const current = view.location;
      const liveAncestors = Array.from(current.ancestorOrigins || []);
      return view !== view.top && current.protocol === 'https:' && current.origin === origin && view.origin === origin
        && !current.username && !current.password && ancestors?.length > 0
        && liveAncestors.length === ancestors.length
        && liveAncestors.every((parent, index) => parent === ancestors[index] && parent.startsWith('https://'))
        && doc.visibilityState === 'visible' && view.innerWidth >= MIN_WIDTH && view.innerHeight >= MIN_HEIGHT;
    }

    async function handle(message) {
      if (message.type === 'hostedCardCancel') {
        if (pending?.ticket === message.ticket) pending = null;
        return {};
      }
      if (!live(message) || !before(message.end)) return {};
      if (message.type === 'hostedCardProbe') {
        // Discovery is identical while unlocked, locked, unpaired and disabled.
        const selection = cardForm.hostedSelection(doc);
        if (!selection) return {};
        const writes = cardForm.hostedWrites(selection);
        const binding = { selection, writes, ticket: message.ticket, end: message.end, url: view.location.href, used: false };
        pending = binding;
        if (!writes.every(({ box }) => visibleNode(box)) || !await sample(view, writes.map(({ box }) => box))
          || pending !== binding || !live(message) || view.location.href !== binding.url
          || !cardForm.sameHostedSelection(selection, cardForm.hostedSelection(doc))) return {};
        return { kinds: [...new Set(selection.fields.map(({ kind }) => kind))] };
      }
      const binding = pending;
      if (!binding || binding.ticket !== message.ticket || binding.used) return {};
      function current() {
        return pending === binding && enabled() && live(message) && before(message.end) && before(binding.end)
          && view.location.href === binding.url
          && cardForm.sameHostedSelection(binding.selection, cardForm.hostedSelection(doc));
      }
      if (!current()) return {};
      if (message.type === 'hostedCardCheck') {
        const nodes = binding.writes.map(({ box }) => box);
        return { ready: nodes.every(visibleNode) && await sample(view, nodes) && current() };
      }
      binding.used = true;
      let written = 0;
      try {
        for (const { box, value } of binding.writes) {
          if (!value(message.values)) continue;
          if (!current() || !visibleNode(box) || !await sample(view, [box]) || !current() || !visibleNode(box)) break;
          const text = value(message.values);
          if (!text || text === box.value) continue;
          setValue(box, text);
          written++;
        }
      } finally {
        if (pending === binding) pending = null;
      }
      return { written };
    }
    return { handle };
  }

  return { create };
})();
if (typeof module !== 'undefined') module.exports = mypassHostedCardFrame;
