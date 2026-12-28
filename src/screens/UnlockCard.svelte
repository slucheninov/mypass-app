<script lang="ts">
  // The locked vault: the app icon, the file name and its location (size and date are in the
  // tooltip), a line when the file is not simply there, and the master password with its submit
  // button inside the field. Shared by the main window's unlock screen and the tray panel (`compact`), so both
  // unlock the same way. The password is an uncontrolled input read once on submit and emptied at
  // once; it is never kept in state. With Touch ID enabled and offered the card puts Touch ID first:
  // the Touch ID view (no password field) prompts once by itself when the window is shown, and the
  // password form follows on "Use password", after three failed prompts, or on a lockout.
  import { onMount, tick } from "svelte";
  import { errorMessage } from "../lib/api";
  import { formatBytes, formatDate } from "../lib/i18n/format";
  import { t } from "../lib/i18n/index.svelte";
  import { platform } from "../lib/platform.svelte";
  import { device } from "../lib/stores/device.svelte";
  import { session } from "../lib/stores/session.svelte";
  import AppIcon from "../lib/ui/AppIcon.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import PasswordField from "../lib/ui/PasswordField.svelte";
  import KeyboardLayoutBadge from "./KeyboardLayoutBadge.svelte";
  import UnlockExtras from "./UnlockExtras.svelte";
  import { connectedInfo, fileNameOf, statusKind, statusLabel } from "./vault-status";
  import VaultLocation from "./VaultLocation.svelte";

  let { compact = false }: { compact?: boolean } = $props();

  let field: PasswordField | undefined = $state();
  let card: HTMLElement | undefined = $state();
  let hasPassword = $state(false);
  let error = $state<string | null>(null);
  let busy = $state(false);
  let shaking = $state(false);
  const uid = $props.id();

  const status = $derived(session.status);
  const path = $derived(status.vaultPath ?? "");
  const kind = $derived(statusKind(status.fileStatus));
  const info = $derived(connectedInfo(status.fileStatus));
  // A file that is gone cannot be unlocked; an unreadable one is left to the backend to explain.
  const canUnlock = $derived(hasPassword && !busy && kind !== "missing");
  const touchFirst = $derived(device.touchFirst);
  const details = $derived.by(() => {
    const parts: string[] = [];
    if (info && info.size !== null) parts.push(formatBytes(info.size));
    if (info?.modified) parts.push(t("Modified %@", [formatDate(info.modified)]));
    return parts;
  });
  const deviceLabel = $derived(
    device.offer?.label === "touchIdOrMacPassword" ? t("Unlock with Touch ID or Mac password") : t("Unlock with Touch ID"),
  );

  onMount(() => device.attach());

  /** Empties a half-typed password and the last error (the tray panel calls it when it hides). */
  export function clear(): void {
    field?.take();
    hasPassword = false;
    error = null;
  }

  export function focus(): void {
    if (device.showTouchId) card?.querySelector<HTMLElement>("[data-touch-unlock]")?.focus();
    else field?.focus();
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!canUnlock || !field) return;
    const password = field.take();
    if (password === "") return;
    busy = true;
    error = null;
    try {
      await session.unlock(password);
    } catch (e) {
      error = errorMessage(e);
      shaking = true;
      await tick();
      field?.focus();
    } finally {
      busy = false;
    }
  }
</script>

<section class="card" class:compact bind:this={card}>
  <div class="vault">
    <AppIcon size={compact ? 36 : 72} />
    <div class="names">
      <h1>{fileNameOf(path)}</h1>
      <div class="folder"><VaultLocation {path} {details} /></div>
      {#if kind && kind !== "connected"}
        <div class="state {kind}" data-testid="vault-status" data-status={kind}>
          <Icon name={kind === "downloading" ? "info" : "warning"} size={13} /><span>{statusLabel(kind)}</span>
        </div>
      {/if}
    </div>
  </div>
  {#if device.showTouchId}
    <div class="touch" data-testid="touch-id-view">
      <span class="fingerprint"><Icon name="fingerprint" size={compact ? 28 : 36} stroke={1.2} /></span>
      <p class="caption">{t("Touch your Touch ID sensor")}</p>
      {#if device.error}<p class="error" role="alert">{device.error}</p>{/if}
      <Button variant="primary" data-touch-unlock disabled={device.pending} onclick={() => void device.unlock()}>{deviceLabel}</Button>
      <Button variant="plain" onclick={() => device.usePassword()}>{t("Use password")}</Button>
    </div>
  {:else}
    {#if (touchFirst || device.blocked) && device.error}<p class="error" role="alert">{device.error}</p>{/if}
    <form onsubmit={submit} class:shaking onanimationend={() => (shaking = false)} aria-busy={busy}>
      <PasswordField
        bind:this={field}
        label={t("Master password")}
        toggle
        focusOnMount
        submit={{ label: t("Unlock"), disabled: !canUnlock, busy }}
        invalid={error !== null}
        describedby={error ? `unlock-error-${uid}` : undefined}
        oninput={(length) => {
          hasPassword = length > 0;
          error = null;
        }}
      >
        {#snippet adornment()}<KeyboardLayoutBadge />{/snippet}
      </PasswordField>
      {#if error}<p class="error" id="unlock-error-{uid}" role="alert">{error}</p>{/if}
    </form>
    {#if touchFirst}
      {#if !device.blocked}
        <div class="again">
          <Button variant={compact ? "plain" : "secondary"} disabled={device.pending} onclick={() => device.tryDeviceAgain()}><Icon name="fingerprint" size={14} />{t("Try Touch ID again")}</Button>
        </div>
      {/if}
    {:else if !device.blocked}
      <UnlockExtras available={platform.deviceUnlockAvailable} variant={compact ? "panel" : "main"} />
    {/if}
  {/if}
</section>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: var(--space-7);
    box-sizing: border-box;
    width: min(320px, 100%);
  }
  .vault {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-6);
    text-align: center;
  }
  .names {
    min-width: 0;
    max-width: 100%;
  }
  h1 {
    margin: 0;
    font-size: var(--font-size-title);
    font-weight: 650;
    letter-spacing: -0.2px;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .folder {
    margin-top: var(--space-1);
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .state {
    display: inline-flex;
    align-items: center;
    gap: var(--space-3);
    margin-top: var(--space-3);
    color: var(--warning);
    font-size: var(--font-size-sm);
  }
  .state.unreadable {
    color: var(--danger);
  }
  .state.downloading {
    color: var(--text-2);
  }
  form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .shaking {
    animation: shake 320ms ease-out;
  }
  @keyframes shake {
    20% {
      transform: translateX(-7px);
    }
    45% {
      transform: translateX(6px);
    }
    70% {
      transform: translateX(-3px);
    }
  }
  .error {
    margin: 0;
    color: var(--danger);
    text-align: center;
  }
  .touch {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-4);
    text-align: center;
  }
  .touch :global(.btn.primary) {
    align-self: stretch;
    min-height: 34px;
  }
  .again {
    display: flex;
    justify-content: center;
  }
  .fingerprint {
    color: var(--accent);
  }
  .caption {
    margin: 0 0 var(--space-3);
    color: var(--text-2);
  }
  /* The tray panel: a row instead of a column. */
  .compact {
    gap: var(--space-5);
    width: 100%;
    padding: 9px 9px 7px;
  }
  .compact .vault {
    flex-direction: row;
    gap: 10px;
    text-align: left;
  }
  .compact h1 {
    font-size: var(--font-size-md);
    font-weight: 600;
    letter-spacing: 0;
  }
  .compact .folder {
    margin-top: 0;
    font-size: var(--font-size-sm);
  }
  .compact .error {
    font-size: var(--font-size-sm);
    text-align: left;
  }
</style>
