import { afterEach, describe, expect, it } from "vitest";
import { makeEntry } from "../test/fixtures";
import { cardExpired, cardSubtitle } from "./card-text";
import { setLanguage } from "./i18n/index.svelte";
import { listSections } from "./list-sections";
import { cardDto } from "../test/fixtures";

afterEach(() => setLanguage("en"));

const now = new Date(2026, 5, 15, 12, 0, 0);
const row = (title: string, ms: number | null = null) => ({ ...makeEntry({ id: title, title, modified: 1 }).summary, created: ms, accessed: ms });
const heads = (rows: ReturnType<typeof row>[], sort: Parameters<typeof listSections>[1]) =>
  listSections(rows, sort, now)?.map((s) => `${s.label}:${s.items.length}`) ?? null;

describe("list sections", () => {
  it("a_short_list_and_the_usage_sort_have_no_sections", () => {
    const rows = "abcdefg".split("").map((c) => row(c));
    expect(heads(rows, "title")).toBeNull();
    expect(heads([...rows, row("h")], "title")).toHaveLength(8);
    expect(heads([...rows, row("h")], "usageCount")).toBeNull();
  });

  it("titles_group_by_first_letter_and_everything_else_under_a_hash", () => {
    const names = ["1Password", "@home", "Apple", "asana", "Box", "\u0416\u0443\u043a", "\u0436\u0430\u0431\u0430", "\u{1F600} smile"];
    expect(heads(names.map((n) => row(n)), "title")).toEqual(["#:2", "A:2", "B:1", "\u0416:2", "#:1"]);
    // Keys stay unique when a heading comes back.
    const keys = listSections(names.map((n) => row(n)), "title", now)!.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("dates_no_calendar_can_hold_share_a_section_of_their_own", () => {
    // KDBX stores seconds in 64 bits; a JavaScript date ends at 8.64e15 ms on either side.
    const rows = [9e15, 1e300, now.getTime(), -9e15, -1e300, null, null, null].map((ms, i) => row(`r${i}`, ms));
    expect(heads(rows, "created")).toEqual(["\u2014:2", "Today:1", "\u2014:5"]);
    expect(heads(rows, "accessed")).toEqual(["\u2014:2", "Today:1", "\u2014:2", "Never used:3"]);
  });

  it("dates_group_by_calendar_day_then_by_month", () => {
    const at = (month: number, day: number, hour = 12) => new Date(2026, month, day, hour).getTime();
    const rows = [at(5, 15, 1), at(5, 14, 23), at(5, 9), at(5, 1), at(4, 17), at(3, 2), at(3, 1), null].map((ms, i) => row(`r${i}`, ms));
    expect(heads(rows, "created")).toEqual([
      "Today:1", "Yesterday:1", "Previous 7 days:1", "Previous 30 days:2", "April 2026:2", "\u2014:1",
    ]);
    expect(heads(rows, "accessed")?.at(-1)).toBe("Never used:1");
  });
});

describe("card rows", () => {
  it("a_card_is_good_through_its_last_month", () => {
    expect(cardExpired({ month: 6, year: 2026 }, now)).toBe(false);
    expect(cardExpired({ month: 5, year: 2026 }, now)).toBe(true);
    expect(cardExpired({ month: 12, year: 2025 }, now)).toBe(true);
    expect(cardExpired(null, now)).toBe(false);
  });

  it("the_subtitle_has_the_last_four_and_the_expiry_or_expired", () => {
    const card = { ...cardDto({ holder: "", number: "4242424242424242", expiry: "11/28", cvv: "" }), expires: { month: 11, year: 2028 } };
    expect(cardSubtitle(card, now)).toBe("\u2022\u2022\u2022\u2022 4242 \u00b7 11/28");
    expect(cardSubtitle({ ...card, expires: { month: 1, year: 2020 } }, now)).toBe("\u2022\u2022\u2022\u2022 4242 \u00b7 Expired");
    expect(cardSubtitle({ ...card, numberLast4: "" }, now)).toBe("11/28");
  });
});
