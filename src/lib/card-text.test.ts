import { describe, expect, it } from "vitest";
import type { CardDto } from "./bindings";
import { cardExpired, cardExpiryText, cardSubtitle } from "./card-text";

const card = (over: Partial<CardDto> = {}): CardDto => ({
  numberLast4: "4242", brand: "Visa", hasExpiry: true, expires: { month: 11, year: 2028 }, holder: "", hasNumber: true, hasCvv: false, ...over,
});

describe("card text", () => {
  it("a_card_is_good_through_the_last_day_of_its_month", () => {
    expect(cardExpired({ month: 11, year: 2028 }, new Date(2028, 10, 30, 23, 59))).toBe(false);
    expect(cardExpired({ month: 11, year: 2028 }, new Date(2028, 11, 1))).toBe(true);
    expect(cardExpired({ month: 12, year: 2028 }, new Date(2028, 11, 31, 23, 59))).toBe(false);
    expect(cardExpired({ month: 12, year: 2028 }, new Date(2029, 0, 1))).toBe(true);
    expect(cardExpired(null)).toBe(false);
  });

  it("an_expiry_that_is_not_a_date_never_reaches_the_subtitle", () => {
    expect(cardSubtitle(card({ expires: null }), new Date(2026, 0, 1))).toBe("\u2022\u2022\u2022\u2022 4242");
    expect(cardExpiryText({ month: 3, year: 2030 })).toBe("03/30");
    expect(cardExpiryText(null)).toBe("");
  });

  it("the_subtitle_drops_what_is_missing", () => {
    const now = new Date(2026, 0, 1);
    expect(cardSubtitle(card(), now)).toBe("\u2022\u2022\u2022\u2022 4242 \u00b7 11/28");
    expect(cardSubtitle(card({ numberLast4: "" }), now)).toBe("11/28");
    expect(cardSubtitle(card({ hasExpiry: false, expires: null }), now)).toBe("\u2022\u2022\u2022\u2022 4242");
    expect(cardSubtitle(card({ numberLast4: "", hasExpiry: false, expires: null }), now)).toBe("");
    expect(cardSubtitle(card(), new Date(2029, 0, 1))).toBe("\u2022\u2022\u2022\u2022 4242 \u00b7 Expired");
  });
});
