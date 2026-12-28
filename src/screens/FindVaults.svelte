<script lang="ts">
  // Lists the `.kdbx` files the backend scanner finds; choosing one goes through the open guard and
  // on to the password step.
  import { api, errorMessage } from "../lib/api";
  import type { FoundVaultFileDto } from "../lib/bindings";
  import { formatBytes, formatDate } from "../lib/i18n/format";
  import { t } from "../lib/i18n/index.svelte";
  import { openVaultAtPath } from "../lib/open-flow";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import Modal from "../lib/ui/Modal.svelte";
  import { fileNameOf } from "./vault-status";
  import VaultLocation from "./VaultLocation.svelte";

  let { onclose }: { onclose: () => void } = $props();

  /** `null` while searching. */
  let files = $state<FoundVaultFileDto[] | null>(null);
  let error = $state<string | null>(null);

  $effect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const found = await api.vaultFindFiles();
        if (!cancelled) files = found;
      } catch (e) {
        if (cancelled) return;
        error = errorMessage(e);
        files = [];
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  let choosing = false;

  async function choose(path: string): Promise<void> {
    if (choosing) return;
    choosing = true;
    try {
      if (await openVaultAtPath(path)) onclose();
    } finally {
      choosing = false;
    }
  }
</script>

<Modal open={true} title={t("Find vault files")} width={520} {onclose}>
  {#if files === null}
    <p class="status" role="status"><span class="spinner" aria-hidden="true"></span>{t("Searching…")}</p>
  {:else if error}
    <p class="error" role="alert">{error}</p>
  {:else if files.length === 0}
    <p class="status">{t("No vault files found")}</p>
  {:else}
    <Card label={t("Find vault files")}>
    <ul>
      {#each files as file (file.path)}
        <li>
          <button type="button" class="row" onclick={() => void choose(file.path)}>
            <span class="tile"><Icon name="vault" size={18} /></span>
            <span class="names">
              <span class="name">{fileNameOf(file.path)}</span>
              <span class="folder"><VaultLocation path={file.path} /></span>
            </span>
            <span class="meta">
              {#if file.size !== null}<span>{formatBytes(file.size)}</span>{/if}
              {#if file.modified !== null}<span>{formatDate(file.modified)}</span>{/if}
            </span>
          </button>
        </li>
      {/each}
    </ul>
    </Card>
  {/if}
  {#snippet footer()}
    <Button onclick={onclose}>{t("Cancel")}</Button>
  {/snippet}
</Modal>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-5);
    width: 100%;
    min-height: 52px;
    padding: 7px 14px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--text);
    text-align: left;
  }
  .row:hover {
    background: var(--hover);
  }
  .tile {
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: var(--selected-tint);
    color: var(--accent);
  }
  .names {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .name {
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .folder {
    color: var(--text-2);
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
  }
  .meta {
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: flex-end;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .status {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-2);
  }
  .error {
    margin: 0;
    color: var(--danger);
  }
  .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid var(--separator);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
