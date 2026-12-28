import { api } from "./api";
import { lockGuard } from "./lock-guard";

/** `123 456` for six digits, `1234 5678` for eight; anything else as it comes. */
export function groupedCode(value: string): string {
  if (value.length === 6) return `${value.slice(0, 3)} ${value.slice(3)}`;
  if (value.length === 8) return `${value.slice(0, 4)} ${value.slice(4)}`;
  return value;
}

/**
 * The live one-time code of an entry (the secret stays in Rust), refetched at every period
 * boundary while started. The countdown follows the clock, not a counter, so a throttled timer
 * cannot leave a stale code on screen past its boundary. The owner calls `stop()` when it goes.
 */
export function createLiveCode(entryId: () => string, onerror?: (error: unknown) => void) {
  let code = $state<string | null>(null);
  let remaining = $state(0);
  let period = $state(30);
  let boundary = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  function stopTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function tick() {
    stopTimer();
    const left = boundary - Date.now();
    if (left <= 0) {
      void fetchCode();
      return;
    }
    remaining = Math.ceil(left / 1000);
    timer = setTimeout(tick, Math.min(1000, left));
  }

  async function fetchCode() {
    const mine = ++generation;
    const unchanged = lockGuard();
    try {
      const next = await api.entryTotp(entryId());
      if (mine !== generation || !unchanged()) return;
      code = next.code;
      period = next.period;
      // At least one second, so a backend answering "0 left" cannot spin the refetch.
      boundary = Date.now() + Math.max(1, next.secondsRemaining) * 1000;
      tick();
    } catch (e) {
      if (mine !== generation || !unchanged()) return;
      code = null;
      onerror?.(e);
    }
  }

  return {
    get code() {
      return code;
    },
    get remaining() {
      return remaining;
    },
    get period() {
      return period;
    },
    start: () => void fetchCode(),
    /** Ends the countdown and drops the code. */
    stop() {
      generation++;
      stopTimer();
      code = null;
    },
  };
}
