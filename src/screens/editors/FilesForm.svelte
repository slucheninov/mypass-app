<script lang="ts">
  // Attachments of a Files item. "Add files..." opens the native dialog from Rust
  // (`attachment_pick`), which hands back single-use tokens, never paths; each token becomes an
  // `{ kind: "add", path: token }` op that the save swaps for the real file. Removing an existing
  // file queues `{ kind: "remove", name }`; nothing reaches the vault until the editor saves.
  import { api } from "../../lib/api";
  import type { EntryEditModel_Serialize, PickedFile } from "../../lib/bindings";
  import { formatBytes } from "../../lib/i18n/format";
  import { t } from "../../lib/i18n/index.svelte";
  import { lockGuard } from "../../lib/lock-guard";
  import { toasts } from "../../lib/stores/toasts.svelte";
  import AddRow from "../../lib/ui/AddRow.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import Icon from "../../lib/ui/Icon.svelte";
  import IconButton from "../../lib/ui/IconButton.svelte";

  let {
    model = $bindable(),
    error = null,
  }: {
    model: EntryEditModel_Serialize;
    /** The localised message of a rejected save (`limitExceeded`), shown under the list. */
    error?: string | null;
  } = $props();

  /** The files picked in this editor, by token (the names and sizes come from Rust). */
  let picked = $state<PickedFile[]>([]);

  const removed = $derived(new Set(model.attachmentOps.flatMap((op) => (op.kind === "remove" ? [op.name] : []))));
  const existing = $derived(model.attachments.filter((a) => !removed.has(a.name)));

  async function add() {
    const unchanged = lockGuard();
    await toasts.guard(async () => {
      const files = await api.attachmentPick();
      if (!unchanged()) return;
      for (const file of files) {
        picked.push(file);
        model.attachmentOps.push({ kind: "add", path: file.token });
      }
    });
  }

  function removeExisting(name: string) {
    model.attachmentOps.push({ kind: "remove", name });
  }

  function removeQueued(token: string) {
    picked = picked.filter((f) => f.token !== token);
    model.attachmentOps = model.attachmentOps.filter((op) => !(op.kind === "add" && op.path === token));
  }

  const size = (bytes: number | null) => (bytes === null ? "" : formatBytes(bytes));
</script>

{#snippet row(name: string, bytes: number | null, remove: () => void)}
  <li>
    <span class="glyph"><Icon name="paperclip" /></span>
    <span class="name">{name}</span>
    <span class="size">{size(bytes)}</span>
    <IconButton icon="trash" label={t("Remove")} onclick={remove} />
  </li>
{/snippet}

<Card label={t("Files")} note={t("8 files per item, 5 MB each")}>
  {#if existing.length + picked.length > 0}
    <ul aria-label={t("Attachments")}>
      {#each existing as file (file.name)}{@render row(file.name, file.size, () => removeExisting(file.name))}{/each}
      {#each picked as file (file.token)}{@render row(file.name, file.size, () => removeQueued(file.token))}{/each}
    </ul>
  {/if}
  {#if error}<p class="error" role="alert" tabindex="-1">{error}</p>{/if}
  <AddRow label={t("Add files…")} onclick={add} />
</Card>

<style>
  li {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    padding: 4px 8px 4px 14px;
  }
  .glyph {
    display: flex;
    flex: none;
    color: var(--accent);
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .size {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .error {
    margin: 0;
    padding: 10px 14px;
    color: var(--danger);
  }
</style>
