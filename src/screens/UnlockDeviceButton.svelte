<script lang="ts">
  import { device } from "../lib/stores/device.svelte";
  import { t } from "../lib/i18n/index.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import Button from "../lib/ui/Button.svelte";
  let { variant = "main" }: { variant?: "main" | "panel" } = $props();
  const offer = $derived(device.offer);
</script>
{#if offer?.canOfferNow && offer.label && !device.blocked}
  <Button variant={variant === "main" ? "secondary" : "plain"} disabled={device.pending} onclick={() => void device.unlock()}>
    <Icon name="fingerprint" size={14} />{offer.label === "touchIdOrMacPassword" ? t("Unlock with Touch ID or Mac password") : offer.label === "touchId" ? t("Unlock with Touch ID") : t("Unlock with Mac password")}
  </Button>
{:else if offer?.label === "masterPasswordRequired"}
  <p class="note">{t("Enter your master password to use Touch ID again.")}</p>
{/if}
{#if device.error}<p class="error" role="alert">{device.error}</p>{/if}

<style>
  p {
    margin: 0;
    font-size: var(--font-size-sm);
    text-align: center;
  }
  .note {
    color: var(--text-2);
  }
  .error {
    color: var(--danger);
  }
</style>
