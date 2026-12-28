<script lang="ts">
  // The header of the entry list: what is shown and how many, the sort, the "+" menu (new items,
  // the generator, imports) and the search field.
  import type { EntryTypeDto } from "../lib/bindings";
  import { categoryLabel, entryTypeIcon } from "../lib/categories";
  import { findGroup } from "../lib/group-tree";
  import { t } from "../lib/i18n/index.svelte";
  import { currentGroup, startNewEntry } from "../lib/new-entry";
  import { openVaultFromDialog } from "../lib/open-flow";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import type { MenuItem } from "../lib/ui/menu";
  import Menu from "../lib/ui/Menu.svelte";
  import Modal from "../lib/ui/Modal.svelte";
  import PaneHeader from "../lib/ui/PaneHeader.svelte";
  import Generator from "./Generator.svelte";
  import SaveIndicator from "./SaveIndicator.svelte";
  import SortMenu from "./SortMenu.svelte";

  let {
    onnewgroup,
    onimportcsv,
  }: {
    /** Opens the group editor for a new group under `parentId` (`null` is the top level). */
    onnewgroup: (parentId: string | null) => void;
    /** The CSV import flow. */
    onimportcsv?: () => void;
  } = $props();

  let search: HTMLInputElement | undefined = $state();
  let generatorOpen = $state(false);

  const title = $derived.by(() => {
    const scope = entries.query.scope;
    if (scope.kind === "category") return categoryLabel(scope.category);
    return (entries.sidebar && findGroup(entries.sidebar.groups, scope.groupId)?.name) || t("Group");
  });
  const count = $derived(entries.items.length);

  const newItems = $derived<MenuItem[]>([
    { id: "login", label: t("New Login"), icon: "login" },
    { id: "card", label: t("New Card"), icon: entryTypeIcon("card") },
    { id: "person", label: t("New Person"), icon: "person" },
    { id: "address", label: t("New Address"), icon: entryTypeIcon("address") },
    { id: "notes", label: t("New Note"), icon: entryTypeIcon("notes") },
    { id: "files", label: t("New Files item"), icon: entryTypeIcon("files") },
    { id: "sep", label: "", separator: true },
    { id: "group", label: t("New Group"), icon: "folder" },
    { id: "generator", label: t("Password Generator…"), icon: "passkey" },
    { id: "sep2", label: "", separator: true },
    { id: "csv", label: t("Import CSV…"), icon: "import" },
    { id: "kdbx", label: t("Open Existing .kdbx…"), icon: "external" },
  ]);

  async function choose(id: string) {
    if (id === "group") onnewgroup(currentGroup());
    else if (id === "generator") generatorOpen = true;
    else if (id === "csv") onimportcsv?.();
    else if (id === "kdbx") {
      // Opening another vault locks this one first: a dirty editor is asked about before anything happens.
      if (await navigation.confirmLeave()) await openVaultFromDialog();
    } else await startNewEntry(id as EntryTypeDto);
  }

  function onkeydown(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      search?.focus();
      search?.select();
    }
  }

  /** Down leaves the field for the results, the way a finder's search field does. */
  function onsearchkey(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" || event.isComposing) return;
    const list = document.querySelector<HTMLElement>('[data-pane="list"] [role="listbox"]');
    if (!list) return;
    event.preventDefault();
    if (!entries.items.some((e) => e.id === navigation.selectedId)) navigation.select(entries.items[0]?.id ?? null);
    list.focus();
  }
</script>

<svelte:window {onkeydown} />

<header class="list-header" data-testid="list-header">
  <PaneHeader>
    <h1 data-tauri-drag-region>{title}</h1>
    <span class="count" aria-hidden="true">{count}</span>
    <!-- The full sentence for assistive technology. -->
    <span class="sr-only" data-testid="list-count"
      >{entries.query.search !== "" ? t("%lld matching items", count) : t("%lld items", count)}</span
    >
    <SaveIndicator />
    <span class="spacer" data-tauri-drag-region></span>
    <SortMenu />
    <Menu items={newItems} onselect={(id) => void choose(id)} label={t("New Entry")} align="end" compact>
      {#snippet trigger()}<Icon name="plus" />{/snippet}
    </Menu>
  </PaneHeader>
  <label class="search">
    <Icon name="search" size={14} />
    <input
      type="search"
      aria-label={t("Search")}
      aria-keyshortcuts="Meta+F Control+F"
      placeholder={t("Search")}
      spellcheck="false"
      bind:this={search}
      value={entries.searchText}
      oninput={(e) => entries.setSearch(e.currentTarget.value)}
      onkeydown={onsearchkey}
    />
    {#if entries.searchText === ""}
      <!-- The shortcut works with either modifier; the styles pick the one this system uses. -->
      <kbd class="on-mac" aria-hidden="true">{"\u2318F"}</kbd><kbd class="on-windows" aria-hidden="true">{"Ctrl+F"}</kbd>
    {/if}
  </label>
</header>

<!-- Mounted only while open: closing (or a lock, which unmounts the shell) drops the generated value. -->
<Modal open={generatorOpen} title={t("Password Generator…")} onclose={() => (generatorOpen = false)}>
  {#if generatorOpen}<Generator />{/if}
  {#snippet footer()}
    <Button onclick={() => (generatorOpen = false)}>{t("Close")}</Button>
  {/snippet}
</Modal>

<style>
  .list-header {
    flex: none;
  }
  .list-header :global(.pane-header) {
    padding-right: 10px;
  }
  h1 {
    min-width: 0;
    margin: 0;
    overflow: hidden;
    font-size: var(--font-size-lg);
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    margin: 1px var(--space-2) 0 var(--space-1);
    color: var(--text-2);
    font-size: var(--font-size-sm);
    font-variant-numeric: tabular-nums;
  }
  .spacer {
    flex: 1;
    align-self: stretch;
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    height: var(--field-height);
    margin: 0 12px 8px;
    padding: 0 8px;
    border: 1px solid var(--control-border);
    border-radius: 8px;
    background: var(--control-bg);
    color: var(--text-2);
  }
  .search input {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--text);
  }
  .search input::placeholder {
    color: var(--text-2);
    opacity: 1;
  }
  .search:focus-within {
    /* Replaces the border instead of doubling it. */
    border-color: var(--accent);
    outline: 1px solid var(--accent);
    outline-offset: 0;
  }
  :global(:root:not([data-os="macos"])) .on-mac,
  :global(:root:not([data-os="windows"])) .on-windows {
    display: none;
  }
  kbd {
    color: var(--text-2);
    font: inherit;
    font-size: var(--font-size-xs);
  }
</style>
