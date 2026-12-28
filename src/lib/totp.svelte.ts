import { SvelteMap } from "svelte/reactivity";
import type { TotpDto } from "./bindings";
import { lockGuard } from "./lock-guard";

/** `123 456` for six digits, `1234 5678` for eight; anything else as it comes. */
export function groupedCode(value: string): string {
  if (value.length === 6) return `${value.slice(0, 3)} ${value.slice(3)}`;
  if (value.length === 8) return `${value.slice(0, 4)} ${value.slice(4)}`;
  return value;
}

export type LiveCode = { code: string; remaining: number; period: number };
export type LiveCodes = ReturnType<typeof createLiveCodes>;

/** How soon a code that had already expired when it arrived is asked for again. */
const RETRY_MS = 1000;

/**
 * The live one-time codes of the watched entries (the secrets stay in Rust): one timer and one
 * request for all of them. `fetch` answers in the order of the ids, `null` for an entry without a
 * code. A code is dropped at the moment the backend says it expires, before its replacement is
 * there, and nothing is kept or fetched while the document is hidden.
 */
export function createLiveCodes(fetch: (ids: string[]) => Promise<(TotpDto | null)[]>, onerror?: (error: unknown) => void) {
  /** How many holders watch each id: a row can be mounted again before its old self is gone. */
  const watched = new Map<string, number>();
  /** `code` is null while an answer that came too late waits for its retry. */
  const live = new SvelteMap<string, { code: string | null; until: number; period: number }>();
  const pending = new Map<string, symbol>();
  let now = $state(Date.now());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let asking = false;

  const hidden = () => document.visibilityState === "hidden";

  function stopTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  /** Follows the clock, not a counter, so a throttled timer cannot keep a stale code alive. */
  function tick() {
    now = Date.now();
    let expired = false;
    for (const [id, { until }] of live) {
      if (until > now) continue;
      live.delete(id);
      expired = true;
    }
    if (expired) void request();
    schedule();
  }

  function schedule() {
    stopTimer();
    if (live.size === 0) return;
    const at = Date.now();
    // The next moment a countdown changes; the last one is the expiry.
    let next = 1000;
    for (const { until } of live.values()) {
      next = Math.min(next, until > at ? (until - at) % 1000 || 1000 : 1);
    }
    timer = setTimeout(tick, next);
  }

  /** Asks for every watched code that is missing, in one request. */
  async function request() {
    const ids = [...watched.keys()].filter((id) => !live.has(id) && !pending.has(id));
    if (ids.length === 0 || hidden()) return;
    const requestId = Symbol();
    for (const id of ids) pending.set(id, requestId);
    const unchanged = lockGuard();
    let answers: (TotpDto | null)[] = [];
    let failure: { error: unknown } | null = null;
    try {
      answers = await fetch(ids);
    } catch (error) {
      failure = { error };
    }
    const current = new Set(ids.filter((id) => pending.get(id) === requestId));
    for (const id of current) pending.delete(id);
    if (!unchanged() || hidden()) return;
    if (failure) {
      if (current.size > 0) onerror?.(failure.error);
      return;
    }
    now = Date.now();
    ids.forEach((id, index) => {
      const answer = answers[index];
      if (!answer || !current.has(id)) return;
      const { code, period } = answer;
      const expiresAt = answer.expiresAt ?? 0;
      // A clock set back must not stretch a code beyond its own period.
      if (expiresAt > now) live.set(id, { code, period, until: Math.min(expiresAt, now + period * 1000) });
      else live.set(id, { code: null, period, until: now + RETRY_MS });
    });
    schedule();
  }

  /** Everything that starts being watched in one go shares a request. */
  function requestSoon() {
    if (asking) return;
    asking = true;
    queueMicrotask(() => {
      asking = false;
      void request();
    });
  }

  function onvisibility() {
    if (hidden()) {
      stopTimer();
      live.clear();
      pending.clear();
    } else requestSoon();
  }

  /** Keeps the code of `id` live until the returned function is called, which also drops it. */
  function watch(id: string): () => void {
    if (watched.size === 0) document.addEventListener("visibilitychange", onvisibility);
    watched.set(id, (watched.get(id) ?? 0) + 1);
    requestSoon();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const holders = (watched.get(id) ?? 1) - 1;
      if (holders > 0) {
        watched.set(id, holders);
        return;
      }
      watched.delete(id);
      live.delete(id);
      pending.delete(id);
      if (watched.size > 0) return;
      stopTimer();
      document.removeEventListener("visibilitychange", onvisibility);
    };
  }

  const nodes = new Map<Element, { id: string; stop: (() => void) | null }>();
  // One observer for all rows, so the rows of a screenful are reported, and asked for, together.
  const observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((records) => {
          for (const { target, isIntersecting } of records) {
            const entry = nodes.get(target);
            if (!entry) continue;
            if (isIntersecting) entry.stop ??= watch(entry.id);
            else {
              entry.stop?.();
              entry.stop = null;
            }
          }
        });

  return {
    watch,
    /** The code of a watched entry, `null` until it is known and from the moment it expires. */
    get(id: string): LiveCode | null {
      const entry = live.get(id);
      if (!entry || entry.code === null) return null;
      const remaining = Math.ceil((entry.until - Math.max(now, Date.now())) / 1000);
      return remaining > 0 ? { code: entry.code, period: entry.period, remaining } : null;
    },
    /** An action: watches `id` while the element is on screen. */
    whileVisible(node: Element, id: string) {
      nodes.set(node, { id, stop: observer ? null : watch(id) });
      observer?.observe(node);
      return {
        destroy() {
          observer?.unobserve(node);
          nodes.get(node)?.stop?.();
          nodes.delete(node);
        },
      };
    },
  };
}
