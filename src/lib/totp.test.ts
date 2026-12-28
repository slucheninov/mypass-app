import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiError, createFakeBackend } from "../test/fakeBackend";
import { calls } from "../test/mainApp";
import { createLiveCode, groupedCode } from "./totp.svelte";

describe("groupedCode", () => {
  it("splits_six_and_eight_digits_in_halves_and_leaves_the_rest", () => {
    expect(groupedCode("123456")).toBe("123 456");
    expect(groupedCode("12345678")).toBe("1234 5678");
    expect(groupedCode("1234567")).toBe("1234567");
  });
});

describe("createLiveCode", () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => void vi.useRealTimers());

  function setup(replies: { code: string; secondsRemaining: number }[]) {
    const fake = createFakeBackend({ session: "unlocked" });
    let n = 0;
    fake.handlers.entryTotp = () => ({ period: 30, ...replies[Math.min(n++, replies.length - 1)]! });
    fake.install();
    return fake;
  }

  it("fetches_again_at_the_period_boundary_and_not_before", async () => {
    const fake = setup([{ code: "111111", secondsRemaining: 5 }, { code: "222222", secondsRemaining: 30 }]);
    const live = createLiveCode(() => "e-github");
    live.start();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(live.code).toBe("111111");
    expect(live.remaining).toBe(1);
    expect(calls(fake, "entryTotp")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(live.code).toBe("222222");
    live.stop();
  });

  it("a_backend_answering_zero_seconds_left_cannot_spin", async () => {
    const fake = setup([{ code: "111111", secondsRemaining: 0 }]);
    const live = createLiveCode(() => "e-github");
    live.start();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(calls(fake, "entryTotp").length).toBeLessThanOrEqual(4);
    live.stop();
  });

  it("stop_drops_the_code_and_ends_the_refetching", async () => {
    const fake = setup([{ code: "111111", secondsRemaining: 2 }]);
    const live = createLiveCode(() => "e-github");
    live.start();
    await vi.advanceTimersByTimeAsync(10);
    live.stop();
    expect(live.code).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls(fake, "entryTotp")).toHaveLength(1);
  });

  it("a_failure_clears_the_code_and_reports_once", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    fake.handlers.entryTotp = () => {
      throw apiError("notFound");
    };
    fake.install();
    const onerror = vi.fn();
    const live = createLiveCode(() => "e-github", onerror);
    live.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(live.code).toBeNull();
    expect(onerror).toHaveBeenCalledTimes(1);
  });
});
