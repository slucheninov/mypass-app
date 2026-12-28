<script lang="ts">
  // The detail pane of one entry. The owner mounts it keyed by the selected id, so everything
  // local (revealed values, Large Type, the websites sheet) is born and dies with the selection.
  // A selected id that is not in the list (a search narrowed it away) is shown all the same; an id
  // the backend does not know shows the "Item not found" state.
  import { onDestroy, onMount } from "svelte";
  import { api, ApiFailure } from "../lib/api";
  import { events, type EntryDetailDto_Serialize, type FieldRef } from "../lib/bindings";
  import { formatDate } from "../lib/i18n/format";
  import { i18n, t } from "../lib/i18n/index.svelte";
  import { lockGuard } from "../lib/lock-guard";
  import { createRevealGroup } from "../lib/secret.svelte";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import { entryTypeIcon, entryTypeLabel } from "../lib/categories";
  import Avatar from "../lib/ui/Avatar.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Banner from "../lib/ui/Banner.svelte";
  import Card from "../lib/ui/Card.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import Menu from "../lib/ui/Menu.svelte";
  import type { MenuItem } from "../lib/ui/menu";
  import Modal from "../lib/ui/Modal.svelte";
  import PaneHeader from "../lib/ui/PaneHeader.svelte";
  import AddressDetail from "./AddressDetail.svelte";
  import PersonDetail from "./PersonDetail.svelte";
  import CardDetail from "./CardDetail.svelte";
  import CardVisual from "./CardVisual.svelte";
  import CustomField from "./CustomField.svelte";
  import WebsitesSheet from "./editors/WebsitesSheet.svelte";
  import FilesDetail from "./FilesDetail.svelte";
  import GroupPicker from "./GroupPicker.svelte";
  import LargeType from "./LargeType.svelte";
  import LoginDetail from "./LoginDetail.svelte";
  import NotesDetail from "./NotesDetail.svelte";

  let {
    id,
    onopenhistory,
  }: {
    id: string;
    /** Opens the history modal (Task 10). Without it there is no History action. */
    onopenhistory?: (id: string) => void;
  } = $props();

  // One group per selected entry: every revealed value of this pane excludes the others.
  const group = createRevealGroup();

  let detail = $state<EntryDetailDto_Serialize | null>(null);
  let missing = $state(false);
  let largeType = $state<FieldRef | null>(null);
  let confirmingPurge = $state(false);
  let restoringTo = $state(false);
  let moving = $state(false);
  let generation = 0;

  const guard = (work: () => Promise<unknown>) => toasts.guard(work);
  const binEnabled = $derived(entries.sidebar?.recycleBinEnabled ?? false);

  async function load() {
    const mine = ++generation;
    const unchanged = lockGuard();
    try {
      const next = await api.entryGet(id);
      if (mine !== generation || !unchanged()) return;
      // Content changed (an edit, a sync): a revealed value could be stale, so it goes.
      if (detail && detail.modified !== next.modified) {
        group.hideAll();
        largeType = null;
      }
      detail = next;
      missing = false;
    } catch (e) {
      if (mine !== generation || !unchanged()) return;
      if (e instanceof ApiFailure && e.code === "notFound") {
        group.hideAll();
        largeType = null;
        detail = null;
        missing = true;
      } else toasts.reportError(e);
    }
  }

  // `unlisten` answers with a promise that can reject while the window is torn down; that is not
  // actionable, so it is swallowed.
  const quietly = (off: (() => unknown) | null) => {
    try {
      void Promise.resolve(off?.()).catch(() => undefined);
    } catch {
      // Nothing left to unhook.
    }
  };

  onMount(() => {
    void load();
    let off: (() => unknown) | null = null;
    let gone = false;
    void events.vaultChanged
      .listen(() => void load())
      .then((unlisten) => (gone ? quietly(unlisten) : (off = unlisten)));
    return () => {
      gone = true;
      quietly(off);
    };
  });

  onDestroy(() => {
    generation++;
    group.destroy();
    // The websites sheet's model is ours; an editor's model (a different presentation) is not.
    if (navigation.presentation === "browse" && navigation.editModel?.id === id) navigation.editModel = null;
  });

  function showLargeType(field: FieldRef) {
    group.hideAll();
    largeType = field;
  }

  // ---- header actions ----

  const toggleFavorite = () => guard(() => api.entrySetFavorite(id, !(detail?.favorite ?? false)));
  const edit = () =>
    guard(async () => {
      const unchanged = lockGuard();
      const model = await api.entryEditModel(id);
      if (unchanged()) navigation.requestOpenEditor(model);
    });
  // No group: the backend returns the entry to the group it was deleted from (the root if that is gone).
  const restore = () => guard(() => api.entryRestore(id, null));
  const restoreTo = (groupId: string) => {
    restoringTo = false;
    return guard(() => api.entryRestore(id, groupId));
  };

  function showGroup() {
    if (!detail) return;
    // `id` is a live view of the selection, which `setScope` clears: read it first.
    const mine = id;
    // Selecting a scope drops the selection; the entry stays selected so its pane stays open.
    navigation.setScope({ kind: "group", groupId: detail.groupId });
    navigation.select(mine);
  }

  /** Where the selection goes when this entry leaves the list: the row below, else the one above. */
  function neighbour(): string | null {
    const items = entries.items;
    const at = items.findIndex((e) => e.id === id);
    return items[at + 1]?.id ?? items[at - 1]?.id ?? null;
  }

  const remove = (permanent: boolean) =>
    guard(async () => {
      const next = neighbour();
      const unchanged = lockGuard();
      if (permanent) await api.entryPurge(id);
      else await api.entryDelete(id);
      if (unchanged() && navigation.selectedId === id) navigation.select(next);
    });

  function requestDelete() {
    if (detail?.inRecycleBin || !binEnabled) confirmingPurge = true;
    else void remove(false);
  }

  const moveTo = (groupId: string) => {
    moving = false;
    return guard(() => api.entryMove(id, groupId));
  };

  /** The copy lands next to the original and becomes the selection. */
  const duplicate = () =>
    guard(async () => {
      const unchanged = lockGuard();
      const copy = await api.entryClone(id);
      if (unchanged()) navigation.select(copy);
    });

  const menuItems = $derived.by((): MenuItem[] => {
    if (!detail) return [];
    const history: MenuItem[] =
      onopenhistory && detail.historyCount > 0
        ? [{ id: "history", label: t("History (%lld)", detail.historyCount), icon: "clock" }]
        : [];
    return [
      // A deleted entry is brought back with Restore, not moved or copied.
      ...(detail.inRecycleBin
        ? [{ id: "restore-to", label: t("Restore to…"), icon: "folder" as const }]
        : [
            { id: "duplicate", label: t("Duplicate"), icon: "duplicate" as const },
            { id: "move", label: t("Move to…"), icon: "folder" as const },
          ]),
      ...history,
      { id: "sep", label: "", separator: true },
      {
        id: "delete",
        label: detail.inRecycleBin || !binEnabled ? t("Delete permanently") : t("Delete"),
        icon: "trash",
        danger: true,
      },
    ];
  });

  function onmenu(action: string) {
    if (action === "duplicate") void duplicate();
    else if (action === "move") moving = true;
    else if (action === "restore-to") restoringTo = true;
    else if (action === "history") onopenhistory?.(id);
    else if (action === "delete") requestDelete();
  }

  // ---- the security banner ----

  /** `A`, `A and B`, or two names and how many more. */
  function reusedText(titles: string[]): string {
    const named = titles.length > 3 ? [...titles.slice(0, 2), t("%lld more", titles.length - 2)] : titles;
    const list = new Intl.ListFormat(i18n.lang, { type: "conjunction" }).format(named);
    return t("This password is also used in %@.", [list]);
  }

  const banner = $derived.by((): { text: string; websiteOnly: boolean; noPassword: boolean } | null => {
    if (!detail || detail.flags.length === 0) return null;
    const { flags, reusedWith } = detail;
    const parts: string[] = [];
    if (flags.includes("reused") && reusedWith.length > 0) parts.push(reusedText(reusedWith));
    if (flags.includes("weak")) parts.push(t("This password is weak."));
    if (flags.includes("emptyPassword")) parts.push(t("This login has no password."));
    const websiteOnly = parts.length === 0;
    if (flags.includes("insecureUrl")) parts.push(t("The website address is not encrypted (http)."));
    return parts.length === 0 ? null : { text: parts.join(" "), websiteOnly, noPassword: flags.includes("emptyPassword") };
  });

  // ---- change the websites in place ----

  const changeWebsite = () =>
    guard(async () => {
      const unchanged = lockGuard();
      const model = await api.entryEditModel(id);
      // The model is held by the store (nulled on cancel, save, lock and selection change) while
      // the presentation stays "browse": this is not the full editor.
      if (unchanged() && navigation.presentation === "browse") navigation.editModel = model;
    });

  async function saveWebsites() {
    const model = navigation.editModel;
    if (!model) return;
    try {
      await api.entrySave($state.snapshot(model));
      navigation.editModel = null;
      void load();
    } catch (e) {
      toasts.reportError(e);
    }
  }

  const sheetModel = $derived(
    navigation.presentation === "browse" && navigation.editModel?.id === id ? navigation.editModel : null,
  );
</script>

{#if detail}
  <article class="detail" aria-labelledby="entry-title-{id}">
    <div class="bar">
      <PaneHeader>
        <span class="spacer" data-tauri-drag-region></span>
        {#if detail.inRecycleBin}
          <Button onclick={restore}>{t("Restore")}</Button>
        {:else}
          <!-- A toggle keeps one name; the tooltip says what a click does. -->
          <IconButton
            icon="star"
            tone="favorite"
            label={t("Favorite")}
            pressed={detail.favorite}
            tooltip={detail.favorite ? t("Remove from Favorites") : t("Add to Favorites")}
            onclick={toggleFavorite}
          />
          <Button onclick={edit}>{t("Edit")}</Button>
        {/if}
        <Menu items={menuItems} onselect={onmenu} label={t("More actions")} align="end" compact>
          {#snippet trigger()}<Icon name="more" />{/snippet}
        </Menu>
      </PaneHeader>
    </div>

    <div class="content">
      {#snippet place(detail: EntryDetailDto_Serialize)}
        <p class="place">
          {entryTypeLabel(detail.entryType)}<span class="dot" aria-hidden="true">·</span><button type="button" class="link" onclick={showGroup}
            >{detail.groupName}</button
          >
        </p>
      {/snippet}
      {#if detail.entryType === "card" && detail.card}
        <header class="drawn">
          <CardVisual card={detail.card} title={detail.title} titleId="entry-title-{id}" />
          {@render place(detail)}
        </header>
      {:else}
        <header>
          <Avatar text={detail.title} size={60} icon={entryTypeIcon(detail.entryType)} />
          <div class="titles">
            <h2 id="entry-title-{id}">{detail.title}</h2>
            {@render place(detail)}
          </div>
        </header>
      {/if}

      {#if banner}
        <Banner>
          {banner.text}
          {#snippet actions()}
            <Button variant="plain" size="small" onclick={banner.websiteOnly ? changeWebsite : edit}>
              {banner.websiteOnly ? t("Change…") : banner.noPassword ? t("Add password") : t("Change password")}
            </Button>
          {/snippet}
        </Banner>
      {/if}

      {#if detail.entryType === "login"}
        <LoginDetail {detail} {group} onlargetype={showLargeType} onchangewebsite={changeWebsite} />
      {:else if detail.entryType === "address" && detail.address}
        <AddressDetail entryId={id} address={detail.address} lines={detail.block} onlargetype={showLargeType} />
      {:else if detail.entryType === "person" && detail.person}
        <PersonDetail
          entryId={id}
          person={detail.person}
          lines={detail.block}
          addresses={detail.personAddresses}
          onlargetype={showLargeType}
        />
      {:else if detail.entryType === "card" && detail.card}
        <CardDetail entryId={id} card={detail.card} {group} onlargetype={showLargeType} />
      {/if}
      {#if detail.customFields.length > 0}
        <Card label={t("Custom fields")}>
          {#each detail.customFields as field (field.key)}
            <CustomField entryId={id} {field} {group} onlargetype={showLargeType} />
          {/each}
        </Card>
      {/if}
      {#if detail.hasNotes}<NotesDetail entryId={id} {group} />{/if}
      {#if detail.attachments.length > 0}<FilesDetail entryId={id} attachments={detail.attachments} />{/if}

      <footer>
        {#if detail.modified !== null}<span>{t("Modified %@", [formatDate(detail.modified, "datetime")])}</span>{/if}
        {#if onopenhistory && detail.historyCount > 0}
          {#if detail.modified !== null}<span aria-hidden="true">·</span>{/if}
          <button type="button" class="link" onclick={() => onopenhistory(id)}>{t("History (%lld)", detail.historyCount)}</button>
        {/if}
      </footer>
    </div>
  </article>
{:else if missing}
  <PaneHeader />
  <div class="missing" role="status">{t("Item not found")}</div>
{/if}

<!-- Siblings of the rows, so a row re-render cannot leak or recreate them. -->
{#if largeType}
  <LargeType entryId={id} field={largeType} onclose={() => (largeType = null)} />
{/if}

{#if sheetModel}
  <WebsitesSheet model={sheetModel} onsave={saveWebsites} oncancel={() => (navigation.editModel = null)} />
{/if}

<GroupPicker
  open={restoringTo}
  title={t("Choose a group")}
  onpick={(groupId) => void restoreTo(groupId)}
  onclose={() => (restoringTo = false)}
/>

<GroupPicker
  open={moving}
  onpick={(groupId) => void moveTo(groupId)}
  onclose={() => (moving = false)}
  current={detail?.groupId ?? null}
/>

{#if confirmingPurge}
  <Modal open={true} title={t("Delete permanently")} onclose={() => (confirmingPurge = false)}>
    <p>{t("This entry will be permanently deleted. This cannot be undone.")}</p>
    {#snippet footer()}
      <Button onclick={() => (confirmingPurge = false)}>{t("Cancel")}</Button>
      <Button
        variant="danger"
        onclick={() => {
          confirmingPurge = false;
          void remove(true);
        }}>{t("Delete permanently")}</Button
      >
    {/snippet}
  </Modal>
{/if}

<style>
  .bar {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--canvas);
  }
  .spacer {
    flex: 1;
    align-self: stretch;
  }
  .content {
    box-sizing: border-box;
    max-width: calc(var(--content-width) + 52px);
    margin: 0 auto;
    padding: 4px 26px 28px;
  }
  header {
    display: flex;
    align-items: center;
    gap: var(--space-7);
    margin-bottom: 18px;
  }
  .drawn {
    display: block;
  }
  .titles {
    flex: 1;
    min-width: 0;
  }
  h2 {
    margin: 0;
    font-size: var(--font-size-title);
    font-weight: 650;
    letter-spacing: -0.2px;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .place {
    margin: 2px 0 0;
    color: var(--text-2);
  }
  .dot {
    margin: 0 0.4em;
  }
  .link {
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .link:hover {
    color: var(--accent);
    text-decoration: underline;
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 2px 14px 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .missing {
    padding: 40px 24px;
    color: var(--text-2);
    text-align: center;
  }
</style>
