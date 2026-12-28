<script lang="ts">
  // The bar with the vault's own actions: Deleted (also a drop target for entries), Lock and
  // Settings. It sits at the bottom of the sidebar, and at the bottom of the list while the
  // sidebar is hidden, so none of them is ever out of reach.
  import { api } from "../lib/api";
  import { dragKind, readDrag } from "../lib/dnd";
  import { t } from "../lib/i18n/index.svelte";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import { session } from "../lib/stores/session.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import Modal from "../lib/ui/Modal.svelte";

  const scope = $derived(navigation.scope);
  const selected = $derived(scope.kind === "category" && scope.category === "deleted");
  const count = $derived(entries.sidebar?.categories.find((c) => c.category === "deleted")?.count ?? 0);

  let over = $state(false);
  // The entry dropped on Deleted in a vault whose recycle bin is disabled, waiting for its confirmation.
  let purging = $state<string | null>(null);

  const run = (action: () => Promise<unknown>) => toasts.guard(action);

  function ondragover(event: DragEvent) {
    if (dragKind(event) !== "entry") return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    over = true;
  }

  /** An entry dropped on Deleted goes to the recycle bin (or, with the bin disabled, is purged after a confirmation). */
  async function ondrop(event: DragEvent) {
    event.preventDefault();
    over = false;
    const dragged = readDrag(event);
    if (dragged?.kind !== "entry") return;
    // An entry already in the bin would be purged by the backend: it leaves through Restore only.
    if (entries.items.find((e) => e.id === dragged.id)?.inRecycleBin) return;
    // A vault without a working bin would purge the entry: that is asked for first.
    if (entries.sidebar?.recycleBinEnabled === false) purging = dragged.id;
    else await run(() => api.entryDelete(dragged.id));
  }

  async function purgeDropped() {
    const id = purging;
    purging = null;
    if (id !== null) await run(() => api.entryPurge(id));
  }

  async function lock() {
    // User-initiated: unsaved edits are asked about first (background locks never are).
    if (!(await navigation.confirmLeave())) return;
    await run(() => session.lock());
  }
</script>

<div class="footer" data-testid="vault-footer">
  <button
    type="button"
    class="deleted"
    class:selected
    class:drop={over}
    data-key="cat:deleted"
    aria-current={selected ? "page" : undefined}
    onclick={() => navigation.setScope({ kind: "category", category: "deleted" })}
    {ondragover}
    ondragleave={() => (over = false)}
    {ondrop}
  >
    <span class="icon"><Icon name="trash" /></span>
    <span class="name">{t("Deleted")}</span>
    {#if count > 0}<span class="count">{count}</span>{/if}
  </button>
  <IconButton icon="lock" label={t("Lock")} onclick={() => void lock()} />
  <IconButton icon="gear" label={t("Settings")} onclick={() => void run(() => api.appOpenSettings())} />
</div>

{#if purging !== null}
  <Modal open={true} title={t("Delete permanently")} onclose={() => (purging = null)}>
    <p class="confirm">{t("This entry will be permanently deleted. This cannot be undone.")}</p>
    {#snippet footer()}
      <Button onclick={() => (purging = null)}>{t("Cancel")}</Button>
      <Button variant="danger" onclick={() => void purgeDropped()}>{t("Delete permanently")}</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .footer {
    display: flex;
    flex: none;
    align-items: center;
    gap: 2px;
    padding: 7px 10px;
    border-top: var(--sep);
  }
  .deleted {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 9px;
    min-width: 0;
    min-height: var(--row-height);
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    text-align: left;
  }
  .deleted:hover {
    background: var(--hover);
  }
  .deleted.selected {
    background: var(--selected);
    font-weight: 600;
  }
  .deleted.drop {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .icon {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 18px;
    color: var(--text-2);
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    color: var(--text-2);
    font-size: var(--font-size-xs);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  .confirm {
    margin: 0;
  }
</style>
