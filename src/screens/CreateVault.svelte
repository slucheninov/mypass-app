<script lang="ts">
  // New vault: name, master password and its confirmation. The location is chosen last, with the
  // native save dialog, and goes through the open guard before `vault_create` is called.
  import { ApiFailure, errorMessage } from "../lib/api";
  import { t } from "../lib/i18n/index.svelte";
  import { confirmOpen } from "../lib/open-guard";
  import { pickSavePath } from "../lib/open-flow";
  import { session } from "../lib/stores/session.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import StrengthMeter from "../lib/ui/StrengthMeter.svelte";
  import type { Strength } from "../lib/strength";
  import Modal from "../lib/ui/Modal.svelte";
  import PasswordField from "../lib/ui/PasswordField.svelte";
  import { fileNameOf } from "./vault-status";

  let { onclose }: { onclose: () => void } = $props();

  const uid = $props.id();
  const formId = `create-vault-${uid}`;
  const nameId = `${formId}-name`;
  let name = $state("");
  let password: PasswordField | undefined = $state();
  let confirm: PasswordField | undefined = $state();
  let passwordLength = $state(0);
  let strength = $state<Strength>(0);
  let error = $state<string | null>(null);
  let busy = $state(false);

  // A plain-language hint only: a short password is allowed.
  const weak = $derived(passwordLength > 0 && passwordLength < 8);

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy || !password || !confirm) return;
    error = null;
    const first = password.peek();
    if (first === "") {
      error = t("Choose a password");
      return;
    }
    if (first !== confirm.peek()) {
      error = t("Passwords do not match");
      return;
    }
    busy = true;
    try {
      const path = await pickSavePath();
      if (path === null || !(await confirmOpen(path))) return;
      // Left in the field until the backend answers, so a path problem does not cost a retype.
      await session.create(path, first, name.trim() || fileNameOf(path).replace(/\.kdbx$/i, ""));
      password?.clear();
      confirm?.clear();
      onclose();
    } catch (e) {
      // A path or I/O problem says nothing against the password: keep it, so only the
      // location has to change.
      if (!(e instanceof ApiFailure && (e.code === "alreadyExists" || e.code === "io"))) {
        password?.clear();
        confirm?.clear();
      }
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }
</script>

<Modal open={true} title={t("Create vault")} width={420} {onclose}>
  <form id={formId} onsubmit={submit}>
    <div class="field">
      <label for={nameId}>{t("Vault name")}</label>
      <input id={nameId} bind:value={name} autocomplete="off" spellcheck="false" />
    </div>
    <div class="group">
      <PasswordField
        bind:this={password}
        label={t("Master password")}
        autocomplete="new-password"
        toggle
        onstrength={(score) => (strength = score)}
        oninput={(length) => {
          passwordLength = length;
          error = null;
        }}
      />
      <StrengthMeter {strength} />
      {#if weak}<p class="hint" role="status">{t("That password is short. Longer is safer.")}</p>{/if}
    </div>
    <PasswordField
      bind:this={confirm}
      label={t("Confirm password")}
      autocomplete="new-password"
      oninput={() => (error = null)}
    />
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <p class="note"><Icon name="info" size={14} /><span>{t("MyPass cannot recover a forgotten master password. Keep a copy of it in a safe place.")}</span></p>
  </form>
  {#snippet footer()}
    <Button onclick={onclose}>{t("Cancel")}</Button>
    <Button type="submit" form={formId} variant="primary" disabled={busy}>{t("Create vault")}</Button>
  {/snippet}
</Modal>

<style>
  form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .group {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  label {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  input {
    min-height: var(--field-height);
    padding: var(--space-2) var(--space-5);
    border: 1px solid var(--control-border);
    border-radius: var(--radius);
    background: var(--control-bg);
  }
  .hint {
    margin: 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .note {
    display: flex;
    gap: var(--space-4);
    margin: 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .note :global(svg) {
    flex: none;
    margin-top: 2px;
  }
  .error {
    margin: 0;
    color: var(--danger);
  }
</style>
