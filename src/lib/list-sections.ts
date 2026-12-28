import type { EntrySummary_Serialize, SortKey } from "./bindings";
import { i18n, t } from "./i18n/index.svelte";

export type ListSection = { key: string; label: string; items: EntrySummary_Serialize[] };

/** Shorter lists read better without headings. */
export const SECTIONS_FROM = 8;

function letterOf(title: string): string {
  const first = [...title.trim()][0]?.toLocaleUpperCase(i18n.lang) ?? "";
  return /\p{L}/u.test(first) ? first : "#";
}

function dateSection(ms: number | null, sort: SortKey, now: Date): { key: string; label: string } {
  if (ms === null) return { key: "none", label: sort === "accessed" ? t("Never used") : "\u2014" };
  const date = new Date(ms);
  // KDBX keeps 64-bit seconds, so a file can hold a time no calendar has.
  if (Number.isNaN(date.getTime())) return { key: sort === "accessed" ? "invalid" : "none", label: "\u2014" };
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysAgo = (days: number) => new Date(midnight.getFullYear(), midnight.getMonth(), midnight.getDate() - days).getTime();
  if (ms >= midnight.getTime()) return { key: "today", label: t("Today") };
  if (ms >= daysAgo(1)) return { key: "yesterday", label: t("Yesterday") };
  if (ms >= daysAgo(7)) return { key: "week", label: t("Previous 7 days") };
  if (ms >= daysAgo(30)) return { key: "month", label: t("Previous 30 days") };
  const label = new Intl.DateTimeFormat(i18n.lang, { month: "long", year: "numeric" }).format(date);
  return { key: `${date.getFullYear()}-${date.getMonth()}`, label: label.charAt(0).toLocaleUpperCase(i18n.lang) + label.slice(1) };
}

/**
 * The rows of the list under headings that follow the sort: first letters for titles, day ranges
 * for dates. The order of `items` is the backend's and never changes; neighbours with the same
 * heading share a section. `null` means one plain list (a short one, or sorted by usage).
 */
export function listSections(items: readonly EntrySummary_Serialize[], sort: SortKey, now: Date = new Date()): ListSection[] | null {
  if (items.length < SECTIONS_FROM || sort === "usageCount") return null;
  const sections: ListSection[] = [];
  for (const item of items) {
    let head: { key: string; label: string };
    if (sort === "title") {
      const letter = letterOf(item.title);
      head = { key: letter, label: letter };
    } else head = dateSection(item[sort], sort, now);
    const last = sections[sections.length - 1];
    if (last?.key === head.key) last.items.push(item);
    else sections.push({ ...head, items: [item] });
  }
  // The backend's collation can return to an earlier letter; the keys stay unique for the UI.
  const seen = new Map<string, number>();
  for (const section of sections) {
    const n = seen.get(section.key) ?? 0;
    seen.set(section.key, n + 1);
    if (n > 0) section.key = `${section.key}#${n}`;
  }
  return sections;
}
