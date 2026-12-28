<script lang="ts">
  // The login-specific part of the editor, in the cards and the order of the detail pane:
  // credentials (username, password with its strength and the generator, one-time password,
  // passkey, sign-in method), websites, custom fields, notes. Title, group and favourite belong to
  // the editor shell. The generator plugs in through `generatorSlot`, which receives `onuse` (puts
  // the chosen value into the password field) and the first website for the rules.
  import { tick, type Snippet } from "svelte";
  import type { EntryEditModel_Serialize } from "../../lib/bindings";
  import { t } from "../../lib/i18n/index.svelte";
  import { formatDate } from "../../lib/i18n/format";
  import { webUrl } from "../../lib/web-url";
  import Button from "../../lib/ui/Button.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import FieldRow from "../../lib/ui/FieldRow.svelte";
  import Modal from "../../lib/ui/Modal.svelte";
  import PasskeyPopover from "../PasskeyPopover.svelte";
  import Icon from "../../lib/ui/Icon.svelte";
  import Select from "../../lib/ui/Select.svelte";
  import { signInMethodName, SIGN_IN_PROVIDERS } from "../../lib/sign-in";
  import type { SignInProvider } from "../../lib/bindings";
  import StrengthMeter from "../../lib/ui/StrengthMeter.svelte";
  import TextArea from "../../lib/ui/TextArea.svelte";
  import TextField from "../../lib/ui/TextField.svelte";
  import { passwordStrength } from "../../lib/strength";
  import CustomFields from "./CustomFields.svelte";
  import WebsiteFields from "./WebsiteFields.svelte";

  let {
    model = $bindable(),
    generatorSlot,
  }: {
    model: EntryEditModel_Serialize;
    generatorSlot?: Snippet<[{ onuse: (value: string) => void; host: string; recordUrl: string | null }]>;
  } = $props();

  let generating = $state(false);
  let passwordInput: HTMLInputElement | undefined = $state();
  let passkeyOpen = $state(false);
  let confirmingRemoval = $state(false);

  const firstUrl = $derived(model.urls.map((u) => webUrl(u)).find((u) => u !== null) ?? null);
  const host = $derived.by(() => {
    try {
      return firstUrl ? new URL(firstUrl).hostname : "";
    } catch {
      return "";
    }
  });

  const signInOptions = $derived([
    { value: "", label: t("None") },
    ...SIGN_IN_PROVIDERS.map((p) => ({ value: p as string, label: signInMethodName(p) })),
  ]);

  function use(value: string) {
    model.password = value;
    generating = false;
    // The generator (and the button that was pressed) is gone: keep the keyboard on the password.
    void tick().then(() => passwordInput?.focus());
  }
</script>

<Card label={t("Login")}>
  <TextField bare label={t("Username")} bind:value={model.username} />
  <TextField
    bare
    secret
    label={t("Password")}
    revealLabel={t("Show password")}
    hideLabel={t("Hide password")}
    bind:value={model.password}
    bind:input={passwordInput}
  >
    {#snippet actions()}
      {#if generatorSlot}
        <Button size="small" aria-expanded={generating} onclick={() => (generating = !generating)}>{t("Generate")}</Button>
      {/if}
    {/snippet}
    {#snippet below()}<StrengthMeter strength={passwordStrength(model.password)} />{/snippet}
  </TextField>
  {#if generatorSlot && generating}
    <div class="generator-slot">{@render generatorSlot({ onuse: use, host, recordUrl: firstUrl })}</div>
  {/if}
  <TextField
    bare
    secret
    label={t("One-time password")}
    bind:value={model.totp}
    placeholder={t("Paste an otpauth link or a secret key")}
  />
  {#if model.passkey}
    {@const passkey = model.passkey}
    <!-- The key is never editable: Remove is deferred to Save (the key is unrecoverable once saved away). -->
    <div class="passkey-row" role="group" aria-label={t("Passkey")}>
      <FieldRow label={t("Passkey")}>
        <span class="passkey" class:muted={model.removePasskey}>
          <Icon name="passkey" size={14} />
          {#if model.removePasskey}
            {t("Passkey will be removed when you save")}
          {:else if !passkey.usable}
            {t("Damaged passkey")}
          {:else if passkey.created !== null}
            {t("Added %@", [formatDate(passkey.created)])}
          {:else}
            {t("Added")}
          {/if}
        </span>
        {#snippet actions()}
          {#if passkey.usable && model.id !== null}
            <Button variant="plain" size="small" aria-label={t("Show passkey details")} aria-expanded={passkeyOpen} onclick={() => (passkeyOpen = !passkeyOpen)}>
              {t("Show")}
            </Button>
          {/if}
          {#if model.removePasskey}
            <Button variant="plain" size="small" id="passkey-undo" onclick={() => (model.removePasskey = false)}>{t("Undo")}</Button>
          {:else}
            <Button variant="plain" size="small" onclick={() => (confirmingRemoval = true)}>{t("Remove")}</Button>
          {/if}
        {/snippet}
      </FieldRow>
      {#if passkeyOpen && model.id !== null && passkey.usable}
        <PasskeyPopover entryId={model.id} context="editor" onclose={() => (passkeyOpen = false)} />
      {/if}
    </div>
  {/if}
  <FieldRow label={t("Sign-in method")}>
    <Select
      bare
      label={t("Sign-in method")}
      value={model.signInProvider ?? ""}
      options={signInOptions}
      onchange={(v) => {
        // The pick is recorded as an explicit edit: a save without one leaves the stored method
        // alone, so a sign-in the browser recorded while the editor was open is kept.
        const provider = v === "" ? undefined : (v as SignInProvider);
        model.signInProvider = provider;
        model.signInEdit = provider ? { op: "set", provider } : { op: "clear" };
      }}
    />
  </FieldRow>
</Card>

<WebsiteFields bind:urls={model.urls} bind:mode={model.uriMatchMode} heading={t("Websites")} />

<CustomFields bind:fields={model.customFields} />

<Card heading={t("Notes")}>
  <TextArea label={t("Notes")} value={model.notes} oninput={(v) => (model.notes = v)} />
</Card>

{#if confirmingRemoval}
  <Modal open={true} title={t("Remove passkey?")} onclose={() => (confirmingRemoval = false)}>
    <p>{t("The passkey is removed when you save. Earlier versions of this item in its history keep the old key.")}</p>
    {#snippet footer()}
      <Button onclick={() => (confirmingRemoval = false)}>{t("Cancel")}</Button>
      <Button
        variant="danger"
        onclick={async () => {
          model.removePasskey = true;
          confirmingRemoval = false;
          // The Remove button that opened this dialog is gone now, so the dialog's focus restore has no
          // target; hand focus to Undo instead of letting it fall to the body.
          await tick();
          document.getElementById("passkey-undo")?.focus();
        }}>{t("Remove")}</Button
      >
    {/snippet}
  </Modal>
{/if}

<style>
  .generator-slot {
    padding: 14px;
    border-radius: inherit;
    background-color: var(--canvas);
  }
  .passkey-row {
    border-radius: inherit;
  }
  .passkey {
    display: inline-flex;
    align-items: center;
    gap: var(--space-3);
  }
  .muted {
    color: var(--text-2);
  }
</style>
