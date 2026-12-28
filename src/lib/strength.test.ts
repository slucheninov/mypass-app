import { describe, expect, it } from "vitest";
import { passwordStrength } from "./strength";

describe("passwordStrength", () => {
  it("an_empty_password_has_no_score", () => {
    expect(passwordStrength("")).toBe(0);
  });

  it("short_repeated_and_sequential_passwords_are_weak", () => {
    for (const weak of ["a", "aaaaaaaaaaaaaaaaaaaa", "12345678", "abcdefgh"]) expect(passwordStrength(weak)).toBe(1);
  });

  it("a_longer_mix_never_scores_lower_than_its_start", () => {
    const full = "kP7#vQ2!mZ9@xR4$wL";
    let last = 0;
    for (let n = 1; n <= full.length; n++) {
      const now = passwordStrength(full.slice(0, n));
      expect(now).toBeGreaterThanOrEqual(last);
      last = now;
    }
    expect(last).toBe(4);
  });
});
