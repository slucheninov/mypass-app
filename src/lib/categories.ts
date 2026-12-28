// The sidebar categories in their order, with their icons and labels. Shared by the sidebar
// and the empty detail pane, so a category looks the same in both places.
import type { Category, EntryTypeDto } from "./bindings";
import { t } from "./i18n/index.svelte";
import type { IconName } from "./ui/icons";

type Row = { category: Category; icon: IconName };

/** What an entry has: the first sidebar section. */
export const SMART_CATEGORIES: readonly Row[] = [
  { category: "all", icon: "all" },
  { category: "favorites", icon: "star" },
  { category: "codes", icon: "clock" },
  { category: "passkeys", icon: "passkey" },
  { category: "security", icon: "security" },
];

/** What an entry is: the "Types" section. */
export const TYPE_CATEGORIES: readonly Row[] = [
  { category: "logins", icon: "login" },
  { category: "cards", icon: "card" },
  { category: "people", icon: "person" },
  { category: "addresses", icon: "address" },
  { category: "notes", icon: "note" },
  { category: "files", icon: "paperclip" },
  { category: "signIn", icon: "link" },
];

const CATEGORIES: readonly Row[] = [...SMART_CATEGORIES, ...TYPE_CATEGORIES, { category: "deleted", icon: "trash" }];

/** The icon of `category`. */
export function categoryIcon(category: Category): IconName {
  return CATEGORIES.find((c) => c.category === category)?.icon ?? "all";
}

/** The translated label of `category`. */
export function categoryLabel(category: Category): string {
  switch (category) {
    case "all":
      return t("All items");
    case "favorites":
      return t("Favorites");
    case "codes":
      return t("Codes");
    case "passkeys":
      return t("Passkeys");
    case "signIn":
      return t("Sign-in methods");
    case "logins":
      return t("Logins");
    case "addresses":
      return t("Addresses");
    case "people":
      return t("People");
    case "cards":
      return t("Cards");
    case "notes":
      return t("Notes");
    case "files":
      return t("Files");
    case "security":
      return t("Security");
    case "deleted":
      return t("Deleted");
  }
}

/** The translated name of an entry type. */
export function entryTypeLabel(type: EntryTypeDto): string {
  switch (type) {
    case "login":
      return t("Login");
    case "address":
      return t("Address");
    case "person":
      return t("Person");
    case "card":
      return t("Card");
    case "notes":
      return t("Note");
    case "files":
      return t("Files");
  }
}

/** The tile icon of an entry type; logins and people show their first letter instead. */
export function entryTypeIcon(type: EntryTypeDto): IconName | undefined {
  switch (type) {
    case "login":
    case "person":
      return undefined;
    case "address":
      return "address";
    case "card":
      return "card";
    case "notes":
      return "note";
    case "files":
      return "paperclip";
  }
}
