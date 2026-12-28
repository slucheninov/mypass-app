<script lang="ts">
  // The earlier versions of one entry, newest first. The list shows only the date, the title and the
  // NAMES of the fields that changed: `entry_history` never carries a value. An old value reaches
  // the webview only through `entry_history_reveal`, one field of the selected version after an
  // explicit click; it is hidden again when the selection or the list changes, the window hides,
  // the modal closes or the vault locks (`createRevealGroup`). Nothing is copied or stored.
  // The owner closes the modal when the selection, the vault or the lock state changes.
  import { onDestroy, onMount, tick } from "svelte";
  import { api, ApiFailure } from "../lib/api";
  import { events, type FieldRef, type HistoryItem } from "../lib/bindings";
  import { formatDate } from "../lib/i18n/format";
  import { t } from "../lib/i18n/index.svelte";
  import { lockGuard } from "../lib/lock-guard";
  import { createRevealGroup } from "../lib/secret.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import Modal from "../lib/ui/Modal.svelte";

  let { entryId, open, onclose }: { entryId: string; open: boolean; onclose: () => void } = $props();

  const uid = $props.id();
  const optionId = (index: number) => `history-${uid}-${index}`;

  let items = $state<HistoryItem[] | null>(null);
  let active = $state(0);
  let confirming = $state<HistoryItem | null>(null);
  let busy = false;
  let listbox: HTMLElement | undefined = $state();
  let generation = 0;

  /** A known KDBX field key as a localised label (R29); an unknown custom key is user data, kept as is. */
  function fieldLabel(key: string): string {
    switch (key) {
      case "Title":
        return t("Title");
      case "UserName":
        return t("Username");
      case "Password":
        return t("Password");
      case "URL":
        return t("Website");
      case "Notes":
      case "MyPass.NotesBody":
        return t("Notes");
      case "otp":
        return t("One-time password");
      case "MyPass.CardNumber":
        return t("Card number");
      case "MyPass.CVV":
        return t("Security code");
      case "MyPass.CardholderName":
        return t("Cardholder");
      case "MyPass.ExpiryDate":
        return t("Expires");
      case "MyPass.URIMatchMode":
        return t("Match mode");
      case "MyPass.EntryType":
        return t("Type");
      case "Attachments":
        return t("Attachments");
      default:
        return key;
    }
  }

  /** The fields of a version whose old value can be revealed: exactly what the backend listed
   *  (`revealable`), so a field the version never held, a code or passkey material is never offered
   *  and a custom field with any valid key is shown. */
  const revealable = (item: HistoryItem) =>
    item.revealable.map((r) => ({ key: r.key, ref: r.field, label: fieldLabel(r.key) }));

  // One old value at a time, for the field named by `shownKey`.
  const group = createRevealGroup();
  const shown = group.create();
  let shownKey = $state<string | null>(null);

  const toggleValue = (item: HistoryItem, key: string, ref: FieldRef) =>
    toasts.guard(async () => {
      const id = `${item.revision}:${key}`;
      if (shownKey === id && shown.value !== null) {
        shown.hide();
        shownKey = null;
        return;
      }
      shownKey = id;
      await shown.reveal(() => api.entryHistoryReveal(entryId, item.revision, ref));
    });

  const changed = (item: HistoryItem): string =>
    [...new Set(item.changedFields.map(fieldLabel))].join(", ");
  const when = (item: HistoryItem): string =>
    item.modified === null ? t("Unknown date") : formatDate(item.modified, "datetime");

  /** A version is the same across a reload when its `revision` matches; its `index` and its date and
   *  title are not enough (two edits can share both). */
  const sameVersion = (a: HistoryItem, b: HistoryItem) => a.revision === b.revision;

  async function load() {
    const mine = ++generation;
    const unchanged = lockGuard();
    try {
      const next = await api.entryHistory(entryId);
      if (mine !== generation || !unchanged()) return;
      // Keep the chosen row and the open confirmation on the same version, not on the same index:
      // a sync or merge may have added or dropped a version meanwhile.
      const selected = items?.[active] ?? null;
      const asked = confirming;
      items = next;
      const at = selected ? next.findIndex((v) => sameVersion(v, selected)) : -1;
      active = at >= 0 ? at : 0;
      confirming = asked ? (next.find((v) => sameVersion(v, asked)) ?? null) : null;
    } catch (e) {
      if (mine !== generation || !unchanged()) return;
      toasts.reportError(e);
      // Nothing to show for an entry the backend no longer knows (or cannot read): close.
      if (items === null || (e instanceof ApiFailure && e.code === "notFound")) onclose();
    }
  }

  onMount(() => {
    void load();
    let off: (() => unknown) | null = null;
    let gone = false;
    const quietly = (fn: (() => unknown) | null) => {
      try {
        void Promise.resolve(fn?.()).catch(() => undefined);
      } catch {
        // Nothing left to unhook.
      }
    };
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
    items = null;
    confirming = null;
    group.destroy();
  });

  const current = $derived(items?.[active] ?? null);
  // A value belongs to one version of one list: another row, a reload or a restore hides it.
  $effect(() => {
    void current;
    void items;
    shown.hide();
    shownKey = null;
  });

  function move(to: number) {
    if (!items || items.length === 0) return;
    active = Math.max(0, Math.min(items.length - 1, to));
    void tick().then(() => document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" }));
  }

  function onkeydown(event: KeyboardEvent) {
    switch (event.key) {
      case "ArrowDown":
        move(active + 1);
        break;
      case "ArrowUp":
        move(active - 1);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move((items?.length ?? 1) - 1);
        break;
      case "Enter":
        if (current) confirming = current;
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  async function restore() {
    const item = confirming;
    confirming = null;
    if (!item || busy) return;
    busy = true;
    const unchanged = lockGuard();
    try {
      await api.entryHistoryRestore(entryId, item.revision);
      // The vault-changed event refetches the detail and the list; the modal has done its job.
      if (unchanged()) onclose();
    } catch (e) {
      if (unchanged()) {
        toasts.reportError(e);
        // The version is gone (trimmed, merged away) or the entry is: look again, the list shows which.
        if (e instanceof ApiFailure && e.code === "notFound") void load();
        await tick();
        listbox?.focus();
      }
    } finally {
      busy = false;
    }
  }
</script>

<Modal {open} title={t("History")} width={460} {onclose}>
  {#if items !== null && items.length === 0}
    <p class="note" role="status">{t("No earlier versions")}</p>
  {:else if items !== null}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="versions"
      role="listbox"
      tabindex="0"
      aria-label={t("History")}
      aria-activedescendant={optionId(active)}
      bind:this={listbox}
      {onkeydown}
    >
      {#each items as item, position (`${item.revision}:${position}`)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          class="version"
          role="option"
          id={optionId(position)}
          tabindex="-1"
          aria-selected={position === active}
          onclick={() => (active = position)}
          ondblclick={() => {
            active = position;
            confirming = item;
          }}
        >
          <span class="when">{when(item)}</span>
          <span class="title">{item.title}</span>
          {#if item.changedFields.length > 0}
            <span class="fields">{t("Changed: %@", [changed(item)])}</span>
          {/if}
        </div>
      {/each}
    </div>
    {#if current}
      {@const values = revealable(current)}
      {#if values.length > 0}
        <div class="values"><Card label={when(current)}>
          {#each values as value (value.key)}
            {@const id = `${current.revision}:${value.key}`}
            {@const text = shownKey === id ? shown.value : null}
            <div class="value">
              <span class="label">{value.label}</span>
              <span class="secret" class:mono={text !== null}>{text ?? "••••••••"}</span>
              <IconButton
                icon={text === null ? "eye" : "eye-off"}
                label={text === null ? t("Show %@", [value.label]) : t("Hide %@", [value.label])}
                onclick={() => void toggleValue(current, value.key, value.ref)}
              />
            </div>
          {/each}
        </Card></div>
      {/if}
    {/if}
  {/if}
  {#snippet footer()}
    <Button onclick={onclose}>{t("Close")}</Button>
    {#if current}
      <Button variant="primary" onclick={() => (confirming = current)}>{t("Restore this version")}</Button>
    {/if}
  {/snippet}
</Modal>

{#if confirming}
  <Modal open={true} title={t("Restore this version")} onclose={() => (confirming = null)}>
    <p>{t("Restore the version from %@? The current version is kept in history.", [when(confirming)])}</p>
    {#snippet footer()}
      <Button onclick={() => (confirming = null)}>{t("Cancel")}</Button>
      <Button variant="primary" onclick={() => void restore()}>{t("Restore")}</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .versions {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    max-height: 300px;
    margin: 0 calc(-1 * var(--space-4));
    padding: var(--space-1);
    overflow-y: auto;
    border-radius: var(--radius-row);
  }
  .version {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 1px;
    padding: 7px 10px;
    border-radius: var(--radius-row);
    transition: background-color var(--motion-fast);
  }
  .version:hover {
    background: var(--hover);
  }
  .version[aria-selected="true"] {
    background: var(--selected-tint);
  }
  .when {
    font-weight: 600;
  }
  .title {
    overflow-wrap: anywhere;
  }
  .fields {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .values {
    margin: var(--space-5) 1px 0;
  }
  .value {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    min-height: 38px;
    padding: var(--space-2) 8px var(--space-2) 14px;
  }
  .value .label {
    flex: 0 0 110px;
    color: var(--text-2);
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
  }
  .value .secret {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }
  .mono {
    font-family: var(--mono);
  }
  .note {
    margin: 0;
    color: var(--text-2);
  }
</style>
