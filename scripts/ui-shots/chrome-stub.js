// A stand-in for the chrome.* APIs, injected before an extension page or the content scripts load.
// `lab` is a JSON value: { messages, replies, storage: { local, session }, tab }. Replies are looked
// up by message type and never leave the page: nothing here reaches a real extension or the app.
export function installChromeStub(lab) {
  const listeners = () => {
    const set = new Set();
    return {
      addListener: (fn) => set.add(fn),
      removeListener: (fn) => set.delete(fn),
      hasListener: (fn) => set.has(fn),
      emit: (value) => { for (const fn of [...set]) fn(value); },
    };
  };
  const settle = (value, callback) => {
    if (typeof callback === "function") setTimeout(() => callback(value), 0);
    return Promise.resolve(value);
  };
  const area = (data) => ({
    get(keys, callback) {
      if (typeof keys === "function") return settle({ ...data }, keys);
      const wanted = keys == null ? Object.keys(data) : typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out = keys && typeof keys === "object" && !Array.isArray(keys) ? { ...keys } : {};
      for (const key of wanted) if (key in data) out[key] = data[key];
      return settle(out, callback);
    },
    set: (values, callback) => settle(void Object.assign(data, values), callback),
    remove: (keys, callback) => settle(void [keys].flat().forEach((key) => delete data[key]), callback),
  });
  // The placeholder expansion Chrome performs (see shared/i18n.js).
  const getMessage = (key, substitutions) => {
    if (key === "@@ui_locale") return lab.language;
    const entry = lab.messages[key];
    if (!entry) return "";
    const list = substitutions == null ? [] : [substitutions].flat();
    const names = Object.fromEntries(Object.entries(entry.placeholders ?? {}).map(([name, p]) => [name.toLowerCase(), p.content]));
    return entry.message.replace(/\$([A-Za-z0-9_@]+)\$|\$\$/g, (match, name) => {
      if (match === "$$") return "$";
      const content = names[name.toLowerCase()];
      return content === undefined ? match : content.replace(/\$([1-9])/g, (_, i) => String(list[Number(i) - 1] ?? ""));
    });
  };
  window.chrome = {
    i18n: { getMessage, getUILanguage: () => lab.language },
    storage: { local: area(lab.storage?.local ?? {}), session: area(lab.storage?.session ?? {}), onChanged: listeners() },
    runtime: {
      id: "mypass-lab",
      lastError: undefined,
      getURL: (path) => `https://extension.lab/${path}`,
      getManifest: () => ({ version: "0.0.0" }),
      // A native prompt stays open until the user acts, so a device unlock never answers here.
      sendMessage: (message, callback) => message?.type === "unlockWithDevice" ? new Promise(() => {}) : settle(structuredClone(lab.replies?.[message?.type]), callback),
      onMessage: listeners(),
      connect: () => {
        const onMessage = listeners();
        const onDisconnect = listeners();
        return {
          onMessage, onDisconnect,
          disconnect: () => onDisconnect.emit(),
          postMessage: (message) => queueMicrotask(() => onMessage.emit(structuredClone(lab.replies?.[message.type]))),
        };
      },
    },
    webNavigation: {
      getAllFrames: async () => lab.frames,
      onCommitted: listeners(),
    },
    tabs: {
      query: (_query, callback) => settle([lab.tab ?? { id: 1, url: "https://github.com/login", active: true, title: "Sign in" }], callback),
      sendMessage: (_id, message, callback) => settle(structuredClone(lab.replies?.[message.type]), callback),
      create: (_options, callback) => settle({ id: 2 }, callback),
    },
    windows: { create: (_options, callback) => settle({ id: 1 }, callback) },
    commands: { getAll: (callback) => settle([{ name: "lock-vault", shortcut: "\u21e7\u2318L" }, { name: "_execute_action", shortcut: "\u21e7\u2318P" }], callback) },
  };
}
