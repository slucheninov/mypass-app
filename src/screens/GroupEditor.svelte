<script module lang="ts">
  /** What the editor works on: a new group under `parentId` (`null` is the top level), or an existing one. */
  export type GroupEditorTarget =
    | { mode: "create"; parentId: string | null }
    | { mode: "edit"; id: string; name: string; emoji: string | null };
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { api, errorMessage } from "../lib/api";
  import { t } from "../lib/i18n/index.svelte";
  import Button from "../lib/ui/Button.svelte";
  import EmojiPicker from "../lib/ui/EmojiPicker.svelte";
  import Modal from "../lib/ui/Modal.svelte";

  let { target, onclose }: { target: GroupEditorTarget; onclose: () => void } = $props();

  // The form starts from the target it is opened for; the parent mounts a fresh editor per target.
  let name = $state(untrack(() => (target.mode === "edit" ? target.name : "")));
  let emoji = $state<string | null>(untrack(() => (target.mode === "edit" ? target.emoji : null)));
  let error = $state<string | null>(null);
  let busy = $state(false);

  async function save(event?: Event) {
    event?.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "" || busy) return;
    busy = true;
    error = null;
    try {
      if (target.mode === "edit") await api.groupUpdate(target.id, trimmed, emoji);
      else await api.groupCreate(target.parentId, trimmed, emoji);
      onclose();
    } catch (e) {
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }
</script>

<Modal open={true} title={target.mode === "edit" ? t("Edit group…") : t("New Group")} width={380} {onclose}>
  <div class="form">
    <label class="field">
      <span>{t("Group name")}</span>
      <input type="text" bind:value={name} autocomplete="off" onkeydown={(e) => e.key === "Enter" && !e.isComposing && void save(e)} />
    </label>
    <div class="field">
      <span>{t("Icon")}</span>
      <EmojiPicker value={emoji} onchange={(v) => (emoji = v)} />
    </div>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <Button onclick={onclose}>{t("Cancel")}</Button>
    <Button variant="primary" disabled={name.trim() === "" || busy} onclick={() => void save()}>{t("Save")}</Button>
  {/snippet}
</Modal>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  input[type="text"] {
    min-height: var(--field-height);
    box-sizing: border-box;
    padding: 0 10px;
    border: 0;
    border-radius: var(--radius);
    background: var(--control-bg);
    box-shadow: 0 0 0 1px var(--control-border);
    color: var(--text);
    font-size: var(--font-size-md);
  }
  .error {
    margin: 0;
    color: var(--danger);
  }
</style>
