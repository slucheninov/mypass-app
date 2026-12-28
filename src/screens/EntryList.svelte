<script lang="ts">
  // The middle pane: the entries of the current scope and search as one listbox. Selection lives
  // in the navigation store (`navigation.selectedId`); the detail pane (Task 8) reads it from
  // there. Every action here is a backend command; no secret value ever reaches this component.
  import { openUrl } from "@tauri-apps/plugin-opener";
  import { tick } from "svelte";
  import { api } from "../lib/api";
  import type { EntrySummary_Serialize, EntryTypeDto, FieldRef } from "../lib/bindings";
  import { cardExpired, cardSubtitle } from "../lib/card-text";
  import { categoryIcon, entryTypeIcon, entryTypeLabel } from "../lib/categories";
  import { startDrag } from "../lib/dnd";
  import { t } from "../lib/i18n/index.svelte";
  import { listSections } from "../lib/list-sections";
  import { startNewEntry } from "../lib/new-entry";
  import { flagLabel, problemText } from "../lib/security";
  import { lockGuard } from "../lib/lock-guard";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import { createLiveCodes } from "../lib/totp.svelte";
  import { webUrl } from "../lib/web-url";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Avatar from "../lib/ui/Avatar.svelte";
  import Button from "../lib/ui/Button.svelte";
  import ContextMenu from "../lib/ui/ContextMenu.svelte";
  import EmptyState from "../lib/ui/EmptyState.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import ProviderMark from "../lib/ui/ProviderMark.svelte";
  import { signInMethodLabel } from "../lib/sign-in";
  import type { IconName } from "../lib/ui/icons";
  import type { MenuItem } from "../lib/ui/menu";
  import Modal from "../lib/ui/Modal.svelte";
  import GroupPicker from "./GroupPicker.svelte";
  import RowCode from "./RowCode.svelte";

  const uid = $props.id();
  const rowId = (id: string) => `entry-row-${uid}-${id}`;

  const items = $derived(entries.items);
  const query = $derived(entries.query);
  const searching = $derived(query.search !== "");
  const inDeletedScope = $derived(query.scope.kind === "category" && query.scope.category === "deleted");
  // The pending list can replace rows from another view or remove a login deleted in this view.
  const isCodes = (scope: typeof query.scope | null) => scope?.kind === "category" && scope.category === "codes";
  const showCodes = $derived(!entries.loading && isCodes(query.scope) && isCodes(entries.itemsScope));
  const codes = createLiveCodes((ids) => api.entryTotps(ids));
  const inSecurityScope = $derived(navigation.inSecurity);
  const filter = $derived(inSecurityScope ? navigation.securityFilter : null);
  const selectedId = $derived(navigation.selectedId);

  let listbox: HTMLElement | undefined = $state();
  let menu = $state<{ x: number; y: number; id: string } | null>(null);
  let confirming = $state<{ kind: "purge"; id: string } | { kind: "empty" } | null>(null);
  let moving = $state<string | null>(null);
  let restoring = $state<string | null>(null);
  // The menu closes before `onselect` runs, so the entry it was opened for is kept here too.
  let menuEntryId: string | null = null;

  /** The headings follow the sort; `null` is one plain list. */
  const sections = $derived(listSections(items, query.sort));

  /** Everything the row's one warning glyph stands for; the problem the list is narrowed to first. */
  function warningsOf(entry: EntrySummary_Serialize): string {
    const flags = [...entry.flags].sort((a, b) => Number(b === filter) - Number(a === filter));
    const labels = flags.map(flagLabel);
    if (cardExpired(entry.card?.expires)) labels.push(t("Expired"));
    if (inSecurityScope && entries.duplicateIds?.has(entry.id)) {
      if (filter === "duplicates") labels.unshift(t("Possible duplicate"));
      else labels.push(t("Possible duplicate"));
    }
    return labels.join(", ");
  }

  /** The second line: what tells this entry from its neighbours, else at least its type. */
  function subtitleOf(entry: EntrySummary_Serialize): string {
    // The reason is what a row of the Security list is about.
    if (inSecurityScope) {
      const warnings = warningsOf(entry);
      if (warnings !== "") return warnings;
    }
    const card = entry.card ? cardSubtitle(entry.card) : "";
    if (card !== "") return card;
    if (entry.subtitle) return entry.subtitle;
    if (entry.signInProvider) return signInMethodLabel(entry.signInProvider);
    if (entry.attachmentCount > 0) return t("%lld files", entry.attachmentCount);
    return entryTypeLabel(entry.entryType);
  }

  // One empty-state text per category, one for a group and one for a search; a heading is a
  // catalog key, so it is translated and found by the key scanner. `create` is the one useful
  // action: a new item of the type the view shows.
  type Empty = { scope: string; heading: string; hint: string | null; icon: IconName; create?: EntryTypeDto };
  const empty = $derived.by((): Empty => {
    if (searching) {
      return { scope: "search", heading: t("No results"), hint: t("No items match “{0}”.", [query.search]), icon: "search" };
    }
    if (filter !== null) return { scope: "filter", heading: t("No logins with this problem"), hint: null, icon: "check" };
    const scope = query.scope;
    if (scope.kind === "group") {
      return { scope: "group", heading: t("This group is empty"), hint: null, icon: "folder", create: "login" };
    }
    const heading = {
      all: t("Nothing here yet"),
      favorites: t("No favorites"),
      codes: t("No items with codes"),
      passkeys: t("No passkeys"),
      signIn: t("No sign-in methods"),
      logins: t("No logins"),
      addresses: t("No addresses"),
      people: t("No people"),
      cards: t("No cards"),
      notes: t("No notes"),
      files: t("No files"),
      security: t("No logins need attention"),
      deleted: t("Deleted is empty"),
    }[scope.category];
    const creates: Partial<Record<typeof scope.category, EntryTypeDto>> = {
      all: "login",
      logins: "login",
      addresses: "address",
      people: "person",
      cards: "card",
      notes: "notes",
      files: "files",
    };
    return { scope: `cat:${scope.category}`, heading, hint: null, icon: categoryIcon(scope.category), create: creates[scope.category] };
  });

  function newLabel(type: EntryTypeDto): string {
    switch (type) {
      case "login":
        return t("New Login");
      case "address":
        return t("New Address");
      case "person":
        return t("New Person");
      case "card":
        return t("New Card");
      case "notes":
        return t("New Note");
      case "files":
        return t("New Files item");
    }
  }

  const byId = (id: string): EntrySummary_Serialize | undefined => items.find((e) => e.id === id);
  const activeRow = $derived(selectedId !== null && byId(selectedId) ? rowId(selectedId) : undefined);

  function select(id: string | null) {
    navigation.select(id);
  }

  // Keep the active row visible while the arrow keys move through a long list.
  $effect(() => {
    if (activeRow) document.getElementById(activeRow)?.scrollIntoView?.({ block: "nearest" });
  });

  function move(to: "next" | "previous" | "first" | "last") {
    if (items.length === 0) return;
    const at = items.findIndex((e) => e.id === selectedId);
    const index =
      to === "first"
        ? 0
        : to === "last"
          ? items.length - 1
          : to === "next"
            ? Math.min(at + 1, items.length - 1)
            : at < 0
              ? 0
              : Math.max(at - 1, 0);
    select(items[index]?.id ?? null);
  }

  /** Back to the dashboard, or to the comparison while the list shows the duplicates. */
  async function leaveEntry() {
    select(null);
    await tick();
    focusDetail();
  }

  async function clearFilter() {
    entries.setSecurityFilter(null);
    await tick();
    // The button that was pressed is gone with the filter.
    (listbox ?? document.querySelector<HTMLElement>('[data-pane="list"]'))?.focus();
  }

  function focusDetail() {
    document.querySelector<HTMLElement>('[data-pane="detail"]')?.focus();
  }

  // ---- actions ----

  /** Until the sidebar answers the bin is assumed to work (the common case). */
  const binEnabled = $derived(entries.sidebar?.recycleBinEnabled ?? true);
  const guard = (work: () => Promise<unknown>) => toasts.guard(work);

  const copy = (id: string, field: FieldRef) =>
    guard(async () => {
      await api.entryCopy(id, field);
      // The value stays in Rust; the toast only says that something was copied.
      toasts.push("success", t("Copied"));
    });

  const openWebsite = (id: string) =>
    guard(async () => {
      const raw = await api.entryReveal(id, { kind: "url" });
      // Only web pages are ever handed to the system; `javascript:`, `file:` and friends are not.
      const url = webUrl(raw);
      if (url === null) {
        toasts.push("error", t("Invalid input"));
        return;
      }
      await openUrl(url);
    });

  /**
   * The entry the editor has open. Deleting, moving or restoring it from the list would be undone
   * by the editor's Save (the backend moves an entry to the editor's group, which brings a
   * binned one back), so the list refuses those actions until the editor closes.
   */
  const isBeingEdited = (id: string) => navigation.editModel?.id === id;

  const toggleFavorite = (entry: EntrySummary_Serialize) => guard(() => api.entrySetFavorite(entry.id, !entry.favorite));

  /** Where the selection goes when `id` leaves the list: the row below, else the row above. */
  function neighbourOf(id: string): string | null {
    const at = items.findIndex((e) => e.id === id);
    return items[at + 1]?.id ?? items[at - 1]?.id ?? null;
  }

  const remove = (entry: EntrySummary_Serialize, permanent: boolean) =>
    guard(async () => {
      const next = neighbourOf(entry.id);
      const unchanged = lockGuard();
      if (permanent) await api.entryPurge(entry.id);
      else await api.entryDelete(entry.id);
      // After a lock the selection is already cleared; a stale one must not outlive it.
      if (unchanged() && navigation.selectedId === entry.id) select(next);
    });

  /**
   * Delete key and menu: an enabled bin takes a live entry at once; anything permanent (an entry
   * already in the bin, or a vault whose bin is disabled) asks first.
   */
  function requestDelete(entry: EntrySummary_Serialize) {
    if (isBeingEdited(entry.id)) return;
    if (entry.inRecycleBin || !binEnabled) confirming = { kind: "purge", id: entry.id };
    else void remove(entry, false);
  }

  async function confirmed() {
    const what = confirming;
    confirming = null;
    if (!what) return;
    if (what.kind === "purge") {
      const entry = byId(what.id);
      if (entry) await remove(entry, true);
      return;
    }
    await guard(async () => {
      const count = await api.entryEmptyBin();
      toasts.push("success", t("%lld items deleted", count));
      select(null);
    });
  }

  // ---- keyboard ----

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    const current = selectedId === null ? undefined : byId(selectedId);
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c") {
      // A text selection elsewhere keeps its own copy.
      if (current?.entryType === "login" && !window.getSelection()?.toString()) {
        event.preventDefault();
        void copy(current.id, { kind: "password" });
      }
      return;
    }
    if (mod || event.altKey) return;
    switch (event.key) {
      case "ArrowDown":
        move("next");
        break;
      case "ArrowUp":
        move("previous");
        break;
      case "Home":
        move("first");
        break;
      case "End":
        move("last");
        break;
      case "Enter":
        if (!current) return;
        focusDetail();
        break;
      case "Delete":
      case "Backspace":
        if (!current) return;
        requestDelete(current);
        break;
      case "ContextMenu":
        if (current) openMenuForRow(current.id);
        break;
      case "F10":
        if (!event.shiftKey) return;
        if (current) openMenuForRow(current.id);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  // ---- context menu ----

  function openMenuForRow(id: string) {
    const rect = document.getElementById(rowId(id))?.getBoundingClientRect();
    menuEntryId = id;
    menu = { id, x: rect ? rect.left + 24 : 0, y: rect ? rect.bottom : 0 };
  }

  function oncontextmenu(event: MouseEvent, entry: EntrySummary_Serialize) {
    event.preventDefault();
    // The list owns focus, so a closed menu hands it back here; the row under the pointer is the selection.
    listbox?.focus();
    select(entry.id);
    menuEntryId = entry.id;
    menu = { id: entry.id, x: event.clientX, y: event.clientY };
  }

  const menuItems = $derived.by((): MenuItem[] => {
    const entry = menu ? byId(menu.id) : undefined;
    if (!entry) return [];
    const login = entry.entryType === "login";
    const edited = isBeingEdited(entry.id);
    return [
      { id: "username", label: t("Copy username"), icon: "copy", disabled: !login },
      { id: "password", label: t("Copy password"), icon: "copy", disabled: !login },
      ...(entry.hasTotp ? [{ id: "code", label: t("Copy code"), icon: "clock" as const }] : []),
      { id: "website", label: t("Open website"), icon: "link", disabled: !login },
      { id: "sep-1", label: "", separator: true },
      { id: "favorite", label: entry.favorite ? t("Remove from Favorites") : t("Add to Favorites"), icon: "star" },
      // A bin entry is brought back with Restore, not moved.
      ...(entry.inRecycleBin
        ? [
            { id: "restore", label: t("Restore"), icon: "undo" as const, disabled: edited },
            { id: "restore-to", label: t("Restore to…"), icon: "folder" as const, disabled: edited },
          ]
        : []),
      { id: "move", label: t("Move to…"), icon: "folder", disabled: entry.inRecycleBin || edited },
      { id: "sep-2", label: "", separator: true },
      {
        id: "delete",
        label: entry.inRecycleBin || !binEnabled ? t("Delete permanently") : t("Delete"),
        icon: "trash",
        danger: true,
        disabled: edited,
      },
    ];
  });

  function onmenu(action: string) {
    const entry = menuEntryId === null ? undefined : byId(menuEntryId);
    if (!entry) return;
    switch (action) {
      case "username":
        void copy(entry.id, { kind: "username" });
        break;
      case "password":
        void copy(entry.id, { kind: "password" });
        break;
      case "code":
        void copy(entry.id, { kind: "totp" });
        break;
      case "website":
        void openWebsite(entry.id);
        break;
      case "favorite":
        void toggleFavorite(entry);
        break;
      case "move":
        moving = entry.id;
        break;
      case "restore":
        void restore(entry.id, null);
        break;
      case "restore-to":
        restoring = entry.id;
        break;
      case "delete":
        requestDelete(entry);
        break;
    }
  }

  async function restore(id: string, groupId: string | null) {
    await guard(() => api.entryRestore(id, groupId));
    await tick();
    listbox?.focus();
  }

  function restoreTo(groupId: string) {
    const id = restoring;
    restoring = null;
    if (id !== null) void restore(id, groupId);
  }

  async function moveTo(groupId: string) {
    const id = moving;
    moving = null;
    if (id === null) return;
    await guard(() => api.entryMove(id, groupId));
    await tick();
    listbox?.focus();
  }
</script>

{#snippet warning(entry: EntrySummary_Serialize)}
  {@const text = warningsOf(entry)}
  {#if text !== ""}
    <span class="glyph warning" role="img" aria-label={text} title={text} data-testid="row-warning"><Icon name="warning" size={14} /></span>
  {/if}
{/snippet}

<!-- One glyph at most: the strongest way to sign in, else that files are attached. -->
{#snippet capability(entry: EntrySummary_Serialize)}
  {#if entry.hasPasskey}
    <span class="glyph" role="img" aria-label={t("Passkey")} title={t("Passkey")}><Icon name="passkey" size={14} /></span>
  {:else if entry.hasTotp}
    <span class="glyph" role="img" aria-label={t("Verification Code")} title={t("Verification Code")}><Icon name="clock" size={14} /></span>
  {:else if entry.signInProvider}
    {@const label = signInMethodLabel(entry.signInProvider)}
    <span class="glyph" role="img" aria-label={label} title={label} data-testid="sign-in-badge"
      ><ProviderMark provider={entry.signInProvider} size={13} /></span
    >
  {:else if entry.attachmentCount > 0}
    {@const label = t("%lld files", entry.attachmentCount)}
    <span class="glyph" role="img" aria-label={label} title={label}><Icon name="paperclip" size={14} /></span>
  {/if}
{/snippet}

{#snippet row(entry: EntrySummary_Serialize)}
  <!-- Keyboard use is the listbox's (aria-activedescendant); the row only answers the pointer. -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="row"
    class:selected={entry.id === selectedId}
    role="option"
    id={rowId(entry.id)}
    tabindex="-1"
    aria-selected={entry.id === selectedId}
    draggable={!entry.inRecycleBin && !isBeingEdited(entry.id)}
    onclick={() => {
      // The listbox keeps focus, so aria-activedescendant is announced for the clicked row.
      listbox?.focus();
      select(entry.id);
    }}
    oncontextmenu={(e) => oncontextmenu(e, entry)}
    ondragstart={(e) => startDrag(e, "entry", entry.id)}
  >
    <Avatar text={entry.title} size={32} icon={entryTypeIcon(entry.entryType)} />
    <span class="text">
      <span class="title" data-part="title">{entry.title}</span>
      <span class="subtitle" data-part="subtitle">{subtitleOf(entry)}</span>
    </span>
    {@render warning(entry)}
    {#if showCodes && entry.hasTotp}
      <RowCode entryId={entry.id} {codes} oncopy={() => void copy(entry.id, { kind: "totp" })} />
    {:else}
      {@render capability(entry)}
    {/if}
  </div>
{/snippet}

<section class="entries" data-testid="entry-list">
  {#if inSecurityScope && (filter !== null || selectedId !== null)}
    <div class="security-bar" data-testid="security-bar">
      {#if selectedId !== null}
        <Button variant="plain" size="small" onclick={() => void leaveEntry()}
          ><Icon name="chevron-left" size={12} />{filter === "duplicates" ? t("Compare") : t("Overview")}</Button
        >
      {/if}
      {#if filter !== null}
        {@const label = problemText(filter).label}
        <button type="button" class="chip" aria-label={t("Clear filter: %@", [label])} title={t("Show all problems")} onclick={() => void clearFilter()}>
          <span>{label}</span><Icon name="close" size={12} />
        </button>
      {/if}
    </div>
  {/if}

  {#if items.length === 0}
    {#if entries.loaded}
      {@const create = empty.create}
      <div class="empty" data-testid="empty-state" data-scope={empty.scope} role="status">
        <EmptyState
          icon={empty.icon}
          text={empty.heading}
          hint={empty.hint}
          action={searching ? t("Clear search") : filter !== null ? t("Show all problems") : create ? newLabel(create) : null}
          onaction={() => {
            if (searching) entries.setSearch("");
            else if (filter !== null) void clearFilter();
            else if (create) void startNewEntry(create);
          }}
        />
      </div>
    {/if}
  {:else}
    {#if inDeletedScope}
      <div class="bar">
        <Button variant="plain" onclick={() => (confirming = { kind: "empty" })}>{t("Empty Deleted")}</Button>
      </div>
    {/if}
    <div
      class="listbox"
      role="listbox"
      tabindex="0"
      aria-label={searching ? t("%lld matching items", items.length) : t("%lld items", items.length)}
      aria-activedescendant={activeRow}
      bind:this={listbox}
      {onkeydown}
    >
      {#if sections}
        {#each sections as section (section.key)}
          <div role="group" aria-label={section.label}>
            <div class="section" data-part="section" aria-hidden="true">{section.label}</div>
            {#each section.items as entry (entry.id)}{@render row(entry)}{/each}
          </div>
        {/each}
      {:else}
        {#each items as entry (entry.id)}{@render row(entry)}{/each}
      {/if}
    </div>
  {/if}
</section>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} opener={listbox ?? null} items={menuItems} onselect={onmenu} onclose={() => (menu = null)} />
{/if}

{#if confirming}
  <Modal
    open={true}
    title={confirming.kind === "empty" ? t("Empty Deleted") : t("Delete permanently")}
    onclose={() => (confirming = null)}
  >
    <p class="confirm">
      {confirming.kind === "empty"
        ? t("Empty Deleted? This cannot be undone.")
        : t("This entry will be permanently deleted. This cannot be undone.")}
    </p>
    {#snippet footer()}
      <Button onclick={() => (confirming = null)}>{t("Cancel")}</Button>
      <Button variant="danger" onclick={() => void confirmed()}
        >{confirming?.kind === "empty" ? t("Empty Deleted") : t("Delete permanently")}</Button
      >
    {/snippet}
  </Modal>
{/if}

<GroupPicker
  open={restoring !== null}
  title={t("Choose a group")}
  onpick={restoreTo}
  onclose={() => (restoring = null)}
/>

<GroupPicker
  open={moving !== null}
  onpick={(groupId) => void moveTo(groupId)}
  onclose={() => (moving = null)}
  current={moving === null ? null : (byId(moving)?.groupId ?? null)}
/>

<style>
  .entries {
    display: flex;
    flex-direction: column;
    height: 100%;
  }
  .bar {
    display: flex;
    flex: none;
    justify-content: flex-end;
    padding: 0 12px var(--space-2);
  }
  .security-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding: 0 12px var(--space-4);
  }
  /* The active filter and the way out of it, in one control. */
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-3);
    min-width: 0;
    min-height: 24px;
    padding: 1px 8px 1px 10px;
    border: 0;
    border-radius: 12px;
    background: var(--selected-tint);
    color: var(--text);
    font-size: var(--font-size-sm);
    font-weight: 500;
    cursor: default;
  }
  .chip span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chip :global(svg) {
    flex: none;
    color: var(--text-2);
  }
  .chip:hover {
    background-image: linear-gradient(var(--hover), var(--hover));
  }
  .listbox {
    flex: 1;
    min-height: 0;
    padding-bottom: 8px;
    overflow-y: auto;
    /* A row brought into view by the keyboard stops below the sticky heading. */
    scroll-padding: 26px 0 8px;
    outline: none;
  }
  .section {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: 8px 18px 3px;
    background: var(--bg);
    color: var(--text-2);
    font-size: var(--font-size-xs);
    font-weight: 600;
  }
  .row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 11px;
    height: 52px;
    margin: 0 8px;
    padding: 0 9px;
    border-radius: var(--radius-row);
    cursor: default;
    user-select: none;
    -webkit-user-select: none;
  }
  /* The hairline starts where the text does and gives way to a filled row on either side. */
  .row + .row::before {
    content: "";
    position: absolute;
    top: 0;
    right: 9px;
    left: 52px;
    height: 1px;
    background: var(--separator);
  }
  .row:hover::before,
  .row:hover + .row::before,
  .row.selected::before,
  .row.selected + .row::before {
    opacity: 0;
  }
  .row:hover {
    background: var(--hover);
  }
  .row.selected {
    background: var(--selected-tint);
  }
  /* The listbox has the focus; its active row shows it. */
  .listbox:focus-visible .row.selected {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .listbox:focus-visible:not([aria-activedescendant]) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .text {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .title,
  .subtitle {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title {
    font-weight: 550;
  }
  .subtitle {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .glyph {
    display: inline-flex;
    flex: none;
    color: var(--text-2);
  }
  .warning {
    color: var(--warning);
  }
  .empty {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: var(--space-8);
    text-align: center;
  }
  .confirm {
    margin: 0;
  }
</style>
