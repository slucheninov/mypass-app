<script lang="ts">
  // What the list is sorted by, and in which direction.
  import type { SortKey, SortOrder } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { entries } from "../lib/stores/entries.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import type { MenuEntry } from "../lib/ui/menu";
  import Menu from "../lib/ui/Menu.svelte";

  const query = $derived(entries.query);

  const SORT_KEYS: SortKey[] = ["title", "created", "modified", "usageCount", "accessed"];
  const SORT_LABEL = (key: SortKey): string => {
    switch (key) {
      case "title":
        return t("Title");
      case "created":
        return t("Date Created");
      case "modified":
        return t("Date Modified");
      case "usageCount":
        return t("Frequently Used");
      case "accessed":
        return t("Recently Used");
    }
  };
  // The direction labels follow the key: letters for the title, counts for usage, dates otherwise.
  const ORDER_LABEL = (key: SortKey, order: SortOrder): string => {
    if (key === "title") return order === "ascending" ? t("A to Z") : t("Z to A");
    if (key === "usageCount") return order === "descending" ? t("Most Used First") : t("Least Used First");
    return order === "descending" ? t("Newest First") : t("Oldest First");
  };
  const ORDERS = (key: SortKey): SortOrder[] => (key === "title" ? ["ascending", "descending"] : ["descending", "ascending"]);

  const sortItems = $derived<MenuEntry[]>([
    { id: "heading", label: t("%lld items sorted by", entries.items.length), heading: true },
    {
      id: "sort-key",
      label: t("Sort by"),
      choices: SORT_KEYS.map((key) => ({ id: `key:${key}`, label: SORT_LABEL(key), checked: query.sort === key })),
    },
    { id: "sep", label: "", separator: true },
    {
      id: "sort-order",
      label: t("Sort order"),
      choices: ORDERS(query.sort).map((order) => ({
        id: `order:${order}`,
        label: ORDER_LABEL(query.sort, order),
        checked: query.order === order,
      })),
    },
  ]);

  function onsort(id: string) {
    const [kind, value] = id.split(":");
    if (kind === "key" && value !== query.sort) void entries.setSort(value as SortKey);
    else if (kind === "order" && value !== query.order) void entries.setOrder(value as SortOrder);
  }
</script>

<Menu items={sortItems} onselect={onsort} label={t("Sort by")} align="end" compact>
  {#snippet trigger()}<Icon name="sort" />{/snippet}
</Menu>
