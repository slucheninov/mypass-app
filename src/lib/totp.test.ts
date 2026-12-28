import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TotpDto } from "./bindings";
import { createLiveCodes, groupedCode } from "./totp.svelte";

describe("groupedCode", () => {
  it("splits_six_and_eight_digits_in_halves_and_leaves_the_rest", () => {
    expect(groupedCode("123456")).toBe("123 456");
    expect(groupedCode("12345678")).toBe("1234 5678");
    expect(groupedCode("1234567")).toBe("1234567");
  });
});

describe("createLiveCodes", () => {
  // Not on a whole second, as in life.
  beforeEach(() => void vi.useFakeTimers({ now: 1_000_250 }));
  afterEach(() => void vi.useRealTimers());

  const dto = (code: string, expiresAt: number): TotpDto => ({ code, expiresAt, period: 30 });
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it("asks_again_at_the_expiry_the_backend_names_and_not_before", async () => {
    const fetch = vi.fn().mockResolvedValueOnce([dto("111111", 1_005_000)]).mockResolvedValue([dto("222222", 1_035_000)]);
    const codes = createLiveCodes(fetch);
    const stop = codes.watch("a");
    await vi.advanceTimersByTimeAsync(4_749);
    expect(codes.get("a")).toEqual({ code: "111111", remaining: 1, period: 30 });
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(codes.get("a")).toEqual({ code: "222222", remaining: 30, period: 30 });
    stop();
  });

  it("an_expired_code_is_gone_while_its_replacement_is_on_the_way", async () => {
    const fetch = vi.fn().mockResolvedValueOnce([dto("111111", 1_002_000)]).mockReturnValue(new Promise(() => {}));
    const codes = createLiveCodes(fetch);
    const stop = codes.watch("a");
    await vi.advanceTimersByTimeAsync(1_750);
    expect(codes.get("a")).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    stop();
  });

  it("all_watched_entries_share_one_request_and_one_timer", async () => {
    const fetch = vi.fn((ids: string[]) => Promise.resolve(ids.map((id) => (id === "c" ? null : dto(id, Math.ceil((Date.now() + 1) / 30_000) * 30_000)))));
    const codes = createLiveCodes(fetch);
    const stops = ["a", "b", "c"].map((id) => codes.watch(id));
    await flush();
    expect(fetch.mock.calls).toEqual([[["a", "b", "c"]]]);
    expect(codes.get("b")?.code).toBe("b");
    expect(codes.get("c")).toBeNull();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const stop of stops) stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(codes.get("a")).toBeNull();
  });

  it("an_answer_that_is_already_too_old_is_not_shown_and_cannot_spin", async () => {
    const fetch = vi.fn(() => Promise.resolve([dto("111111", Date.now())]));
    const codes = createLiveCodes(fetch);
    const stop = codes.watch("a");
    await vi.advanceTimersByTimeAsync(3_100);
    expect(codes.get("a")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
    stop();
  });

  it("a_code_lives_as_long_as_its_last_holder", async () => {
    const fetch = vi.fn(() => Promise.resolve([dto("111111", 1_030_000)]));
    const codes = createLiveCodes(fetch);
    const [first, second] = [codes.watch("a"), codes.watch("a")];
    await flush();
    first();
    first();
    expect(codes.get("a")?.code).toBe("111111");
    second();
    expect(codes.get("a")).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("an_answer_that_arrives_while_hidden_is_dropped", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get");
    let answer!: (codes: TotpDto[]) => void;
    const fetch = vi.fn().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })).mockResolvedValue([dto("222222", 1_030_000)]);
    const codes = createLiveCodes(fetch);
    const stop = codes.watch("a");
    await flush();
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    answer([dto("111111", 1_030_000)]);
    await flush();
    expect(codes.get("a")).toBeNull();
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(codes.get("a")?.code).toBe("222222");
    stop();
    visibility.mockRestore();
  });

  it("reissues_a_pending_request_after_the_window_becomes_visible", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let answer!: (codes: TotpDto[]) => void;
    const fetch = vi.fn().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })).mockResolvedValue([dto("222222", 1_030_000)]);
    const codes = createLiveCodes(fetch);
    const stop = codes.watch("a");
    try {
      await flush();
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await flush();
      expect(codes.get("a")?.code).toBe("222222");
      answer([dto("111111", 1_030_000)]);
      await flush();
      expect(codes.get("a")?.code).toBe("222222");
    } finally {
      stop();
      visibility.mockRestore();
    }
  });

  it("does_not_return_an_expired_code_when_its_timer_has_not_run", async () => {
    const codes = createLiveCodes(() => Promise.resolve([dto("111111", 1_002_000)]));
    const stop = codes.watch("a");
    await flush();
    expect(codes.get("a")?.code).toBe("111111");
    vi.setSystemTime(1_002_000);
    expect(codes.get("a")).toBeNull();
    stop();
  });

  it("a_failure_is_reported_once", async () => {
    const onerror = vi.fn();
    const codes = createLiveCodes(() => Promise.reject(new Error("no")), onerror);
    const stop = codes.watch("a");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(codes.get("a")).toBeNull();
    expect(onerror).toHaveBeenCalledTimes(1);
    stop();
  });
});
