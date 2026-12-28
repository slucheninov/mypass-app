<script lang="ts">
  // The password step for a chosen vault file. Shared by "Open existing vault", "Open another
  // vault…", recents, the finder and the toolbar entry; the open guard has already run.
  import { errorMessage } from "../lib/api";
  import { t } from "../lib/i18n/index.svelte";
  import { session } from "../lib/stores/session.svelte";
  import Banner from "../lib/ui/Banner.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import Modal from "../lib/ui/Modal.svelte";
  import PasswordField from "../lib/ui/PasswordField.svelte";
  import { fileNameOf, folderOf } from "./vault-status";
  import VaultLocation from "./VaultLocation.svelte";

  let { path, onclose }: { path: string; onclose: () => void } = $props();

  const uid = $props.id();
  const formId = `open-vault-${uid}`;
  let field: PasswordField | undefined = $state();
  let hasPassword = $state(false);
  let error = $state<string | null>(null);
  let busy = $state(false);
  const fileName = $derived(fileNameOf(path));
  const folder = $derived(folderOf(path));

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy || !field) return;
    const password = field.take();
    if (password === "") return;
    busy = true;
    error = null;
    try {
      await session.open(path, password);
      onclose();
    } catch (e) {
      error = errorMessage(e);
      field?.focus();
    } finally {
      busy = false;
    }
  }
</script>

<Modal open={true} title={t("Open vault")} subtitle={fileName} width={420} {onclose}>
  {#snippet icon()}<span class="tile"><Icon name="lock" size={22} /></span>{/snippet}
  <form id={formId} onsubmit={submit} aria-busy={busy}>
    <Card>
      {#if folder}
        <!-- One line, cut at the end; the full path is in the tooltip. -->
        <div class="folder"><Icon name="folder" size={14} /><span class="path"><VaultLocation {path} /></span></div>
      {/if}
      <div class="password">
        <PasswordField
          bind:this={field}
          label={t("Master password")}
          toggle
          large
          invalid={error !== null}
          describedby={error ? `${formId}-error` : undefined}
          oninput={(length) => {
            hasPassword = length > 0;
            error = null;
          }}
        />
      </div>
    </Card>
    {#if error}
      <Banner role="alert"><p id="{formId}-error">{error}</p></Banner>
    {/if}
  </form>
  {#snippet footer()}
    <Button onclick={onclose}>{t("Cancel")}</Button>
    <Button type="submit" form={formId} variant="primary" disabled={!hasPassword || busy}>
      {#if busy}<span class="spinner" aria-hidden="true"></span>{/if}{t("Open")}
    </Button>
  {/snippet}
</Modal>

<style>
  form {
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
  }
  form > :global(.group),
  form > :global(.banner) {
    margin-bottom: 0;
  }
  .tile {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    border-radius: 10px;
    background: var(--selected-tint);
    color: var(--accent);
  }
  .folder {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-4) var(--space-5);
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .folder :global(svg) {
    flex: none;
  }
  .path {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .password {
    padding: var(--space-5);
  }
  .spinner {
    width: 12px;
    height: 12px;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
