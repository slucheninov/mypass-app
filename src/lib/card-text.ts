import type { CardDto, CardExpiryDto } from "./bindings";
import { t } from "./i18n/index.svelte";

/** A card is good through the last day of its month. */
export function cardExpired(expires: CardExpiryDto | null | undefined, now: Date = new Date()): boolean {
  if (!expires) return false;
  // `month` is 1-based, so this is the first moment of the following month.
  return now.getTime() >= new Date(expires.year, expires.month, 1).getTime();
}

/** The second line of a card row: `•••• 4242 · 11/28`, or `•••• 4242 · Expired`. */
export function cardSubtitle(card: CardDto, now: Date = new Date()): string {
  const number = card.numberLast4 === "" ? "" : `\u2022\u2022\u2022\u2022 ${card.numberLast4}`;
  const end = cardExpired(card.expires, now) ? t("Expired") : card.expiry;
  return [number, end].filter((part) => part !== "").join(" \u00b7 ");
}
