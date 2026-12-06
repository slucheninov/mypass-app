const assert = require('node:assert/strict');
const { parseHtml } = require('./miniDom.js');
const { t } = require('../shared/i18n.js');

function event(type, fields = {}) {
  return {
    type,
    bubbles: true,
    isTrusted: true,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    ...fields
  };
}

function harness(createController, { visibility = true, supported = true, tracksVisibility = true, send = () => Promise.resolve({ type: "ok" }) } = {}) {
  const document = parseHtml('<html><body><button id="prior">Prior</button><button id="outside">Outside</button></body></html>');
  const createElement = document.createElement.bind(document);
  const prior = document.getElementById('prior');
  const outside = document.getElementById('outside');
  let host;
  let shadow;
  let focused = true;
  document.hasFocus = () => focused;
  document.hidden = false;
  document.removeEventListener = (type, listener) => {
    document.listeners[type] = (document.listeners[type] || []).filter((fn) => fn !== listener);
  };
  // miniDom exposes every shadow root and does not retarget focus. Model those browser
  // boundaries here while keeping the actual render tree and action listeners under test.
  document.createElement = (tag) => {
    const element = createElement(tag);
    const attachShadow = element.attachShadow.bind(element);
    const focus = element.focus.bind(element);
    element.getBoundingClientRect = () => ({ x: 20, y: 40, width: 100, height: 32 });
    element.attachShadow = ({ mode }) => {
      host = element;
      shadow = attachShadow();
      if (mode === 'closed') host.shadowRoot = null;
      return shadow;
    };
    element.focus = () => {
      if (shadow?.contains(element)) {
        document.activeElement = host;
        shadow.activeElement = element;
      } else {
        focus();
        if (shadow) shadow.activeElement = null;
      }
    };
    return element;
  };
  const windowEvents = createElement('window');
  const timers = new Map();
  const frames = new Map();
  let nextTimer = 0;
  let nextFrame = 0;
  let time = 0;
  const observers = [];
  class FakeObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.trackVisibility = tracksVisibility && options.trackVisibility;
      this.targets = new Set();
      this.queued = [];
      observers.push(this);
    }
    observe(target) {
      this.targets.add(target);
      this.queued.push({ target, isVisible: visibility });
    }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    takeRecords() { return this.queued.splice(0); }
  }
  if (supported) document.defaultView.IntersectionObserverEntry = class { get isVisible() { return true; } };
  Object.assign(document.defaultView, {
    IntersectionObserver: FakeObserver,
    performance: { now: () => time },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    CSSStyleSheet: class { replaceSync(cssText) { this.cssText = cssText; } },
    setTimeout(fn, delay) {
      const id = ++nextTimer;
      timers.set(id, { fn, at: time + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) {
      const id = ++nextFrame;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) { frames.delete(id); }
  });
  const sent = [];
  const controller = createController({
    document,
    now: () => time,
    send(message) { sent.push(message); return send(message); }
  });
  prior.focus();
  function button(label, candidate) {
    const found = shadow.querySelectorAll('button').find((node) => candidate
      ? node.getAttribute('aria-label')?.includes(label)
      : node.textContent === t(label));
    assert.ok(found, `expected button: ${label}`);
    return found;
  }
  function frame() {
    for (const id of [...frames.keys()]) {
      const fn = frames.get(id);
      frames.delete(id);
      fn?.(time);
    }
  }
  return {
    controller, document, prior, outside, sent,
    get host() { return host; },
    get shadow() { return shadow; },
    get close() { return shadow.querySelector(`button[aria-label="${t('cancel')}"]`); },
    elapsed(ms, { runTimers = true, runFrames = true } = {}) {
      for (const observer of observers) observer.callback(observer.takeRecords());
      const end = time + ms;
      while (runFrames && !document.hidden && time < end) {
        time = Math.min(time + 16, end);
        frame();
      }
      time = end;
      if (!runTimers) return;
      for (const [id, timer] of timers) {
        if (timer.at > time) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    observers,
    visibility(target, isVisible, queued = false) {
      const observer = observers.find((item) => item.targets.has(target));
      assert.ok(observer, 'the element is observed');
      const entry = { target, isVisible };
      if (queued) observer.queued.push(entry);
      else observer.callback([entry]);
    },
    blurWindow() { focused = false; },
    get pendingTimers() { return timers.size; },
    get pendingFrames() { return frames.size; },
    frame,
    cancelFrames() { frames.clear(); },
    setHidden(hidden) {
      document.hidden = hidden;
      document.documentElement.dispatchEvent(event('visibilitychange', { target: document }));
    },
    exit(isTrusted = true) { windowEvents.dispatchEvent(event('pagehide', { isTrusted })); },
    windowEvent(type) { windowEvents.dispatchEvent(event(type)); },
    button
  };
}

function click(element, isTrusted = true) {
  element.dispatchEvent(event('click', { isTrusted }));
}

function key(element, value, fields) {
  const press = event('keydown', { key: value, ...fields });
  element.dispatchEvent(press);
  return press;
}

module.exports = { harness, event, click, key };
