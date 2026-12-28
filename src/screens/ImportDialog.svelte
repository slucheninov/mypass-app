<script lang="ts">
  // The CSV import dialog. The file is chosen in a native dialog that Rust opens (the webview never
  // names a path): `import_csv_preview` answers with the counts and the first titles only (no
  // password ever reaches this component) or `null` when the user cancelled, and
  // `import_csv_commit(groupId)` then imports the file that preview remembered, exactly once.
  import { onMount } from "svelte";
  import { api, errorMessage } from "../lib/api";
  import type { CsvPreview, SkipReason } from "../lib/bindings";
  import { visibleGroups } from "../lib/group-tree";
  import { t } from "../lib/i18n/index.svelte";
  import { lockGuard } from "../lib/lock-guard";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import { session } from "../lib/stores/session.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Banner from "../lib/ui/Banner.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import Modal from "../lib/ui/Modal.svelte";
  import Select from "../lib/ui/Select.svelte";

  let { onclose }: { onclose: () => void } = $props();

  let preview = $state<CsvPreview | null>(null);
  let error = $state<string | null>(null);
  let busy = $state(false);
  let groupId = $state<string | null>(null);
  let closed = false;
  /** Skipped rows listed before "and N more" (a malformed file can skip thousands). */
  const SKIPPED_SHOWN = 20;

  const rootId = $derived(entries.sidebar?.rootGroupId ?? null);
  const options = $derived.by(() => {
    const sidebar = entries.sidebar;
    if (!sidebar) return [];
    const rows = visibleGroups(sidebar.groups, {}).map(({ node, level }) => ({
      value: node.id,
      label: `${"  ".repeat(level)}${node.name}`,
    }));
    return [{ value: sidebar.rootGroupId, label: t("Vault") }, ...rows];
  });
  // The current group when browsing one, else the top level; a group that is not offered (the bin)
  // falls back to the top level.
  const chosen = $derived.by(() => {
    const wanted = groupId ?? (navigation.scope.kind === "group" ? navigation.scope.groupId : rootId);
    return options.some((o) => o.value === wanted) ? wanted : rootId;
  });

  const reason = (line: number, code: SkipReason): string =>
    code === "fieldCountMismatch"
      ? t("Row %lld: the number of columns does not match", line)
      : t("Row %lld: a quoted value is not closed", line);

  function close() {
    closed = true;
    onclose();
  }

  async function choose(): Promise<void> {
    const unchanged = lockGuard();
    error = null;
    preview = null;
    try {
      const picked = await api.importCsvPreview();
      if (closed || !unchanged()) return;
      if (picked === null) close();
      else preview = picked;
    } catch (e) {
      if (closed || !unchanged()) return;
      error = errorMessage(e);
    }
  }

  async function commit(): Promise<void> {
    if (!preview || chosen === null || busy) return;
    busy = true;
    error = null;
    const unchanged = lockGuard();
    try {
      const result = await api.importCsvCommit(chosen);
      if (!unchanged()) return;
      toasts.push("success", t("%lld items imported", result.imported));
      void entries.refresh();
      close();
    } catch (e) {
      if (unchanged()) {
        // The backend spends the remembered file on every commit, also a failing one: another
        // Import could only fail again, so the dialog goes back to choosing a file.
        preview = null;
        error = errorMessage(e);
      }
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void choose();
    return () => {
      closed = true;
    };
  });

  // A lock takes the dialog (and the remembered file's preview) away.
  $effect(() => {
    if (session.status.state !== "unlocked") close();
  });
</script>

<Modal open={true} title={t("Import CSV")} width={440} onclose={close}>
  <div class="body">
    {#if preview}
      <p class="count">{t("%lld items found", preview.total)}</p>
      {#if preview.sampleTitles.length > 0}
        <Card>
          <ul>
            {#each preview.sampleTitles as title, index (index)}<li class="sample">{title}</li>{/each}
          </ul>
        </Card>
      {/if}
      {#if preview.skipped.length > 0}
        <Banner><ul class="skipped">
          {#each preview.skipped.slice(0, SKIPPED_SHOWN) as row, index (index)}<li>{reason(row.line, row.reason)}</li>{/each}
          {#if preview.skipped.length > SKIPPED_SHOWN}<li>{t("and %lld more", preview.skipped.length - SKIPPED_SHOWN)}</li>{/if}
        </ul></Banner>
      {/if}
      <div class="group">
        <span>{t("Import into")}</span>
        {#if chosen !== null}
          <Select value={chosen} {options} label={t("Import into")} onchange={(id) => (groupId = id)} />
        {/if}
      </div>
    {:else if error === null}
      <p class="hint">{t("Choose a CSV file")}</p>
    {/if}
    {#if error}
      <p class="error" role="alert">{error}</p>
      {#if !preview}
        <Button onclick={() => void choose()}>{t("Choose a CSV file")}</Button>
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    <Button onclick={close}>{t("Cancel")}</Button>
    {#if preview}
      <Button variant="primary" disabled={busy || chosen === null} onclick={() => void commit()}>{t("Import")}</Button>
    {/if}
  {/snippet}
</Modal>

<style>
  .count {
    margin: 0 0 var(--space-4);
    font-weight: 600;
  }
  .sample {
    padding: 7px 14px;
    overflow-wrap: anywhere;
  }
  .skipped {
    max-height: 120px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  .group {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-6);
  }
  .hint {
    margin: 0;
    color: var(--text-2);
  }
  .error {
    margin: 0 0 var(--space-5);
    color: var(--danger);
  }
</style>
