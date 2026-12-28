import { describe, expect, it } from "vitest";
import type { CardDto } from "./bindings";
import { cardExpired, cardSubtitle } from "./card-text";

const card = (over: Partial<CardDto> = {}): CardDto => ({
  numberLast4: "4242", brand: "Visa", expiry: "11/28", expires: { month: 11, year: 2028 }, holder: "", hasNumber: true, hasCvv: false, ...over,
});

describe("card text", () => {
  it("a_card_is_good_through_the_last_day_of_its_month", () => {
    expect(cardExpired({ month: 11, year: 2028 }, new Date(2028, 10, 30, 23, 59))).toBe(false);
    expect(cardExpired({ month: 11, year: 2028 }, new Date(2028, 11, 1))).toBe(true);
    expect(cardExpired({ month: 12, year: 2028 }, new Date(2028, 11, 31, 23, 59))).toBe(false);
    expect(cardExpired({ month: 12, year: 2028 }, new Date(2029, 0, 1))).toBe(true);
    expect(cardExpired(null)).toBe(false);
  });

  it("the_subtitle_drops_what_is_missing", () => {
    const now = new Date(2026, 0, 1);
    expect(cardSubtitle(card(), now)).toBe("\u2022\u2022\u2022\u2022 4242 \u00b7 11/28");
    expect(cardSubtitle(card({ numberLast4: "" }), now)).toBe("11/28");
    expect(cardSubtitle(card({ expiry: "", expires: null }), now)).toBe("\u2022\u2022\u2022\u2022 4242");
    expect(cardSubtitle(card({ numberLast4: "", expiry: "", expires: null }), now)).toBe("");
    expect(cardSubtitle(card(), new Date(2029, 0, 1))).toBe("\u2022\u2022\u2022\u2022 4242 \u00b7 Expired");
  });
});
