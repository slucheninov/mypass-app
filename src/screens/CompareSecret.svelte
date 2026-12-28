<script lang="ts">
  // One withheld value in the comparison of two logins. It is asked for on an explicit click and
  // forgotten on hide, lock, a hidden window, a minute without the window in front, and as soon as
  // the comparison moves on (the owner keys it by the exact version of the entry). Both sides of a
  // row may be open at once: comparing them is the point.
  import { onDestroy, onMount } from "svelte";
  import { api } from "../lib/api";
  import type { FieldRef } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { createRevealed, onWindowHidden } from "../lib/secret.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import SecretText from "./SecretText.svelte";

  let { entryId, field, name, plain = false }: {
    entryId: string;
    field: FieldRef;
    /** What the value is and whose, for the button's accessible name. */
    name: string;
    /** Prose, not a password: no monospace and no coloured digits. */
    plain?: boolean;
  } = $props();

  const BLUR_HIDE_MS = 60_000;
  const secret = createRevealed();
  const shown = $derived(secret.value);
  let timer: ReturnType<typeof setTimeout> | undefined;

  onMount(() => onWindowHidden(() => secret.hide()));
  onDestroy(() => {
    clearTimeout(timer);
    secret.hide();
  });

  function toggle() {
    if (shown !== null) secret.hide();
    else void toasts.guard(() => secret.reveal(() => api.entryReveal(entryId, field)));
  }
</script>

<svelte:window
  onblur={() => {
    clearTimeout(timer);
    timer = setTimeout(() => secret.hide(), BLUR_HIDE_MS);
  }}
  onfocus={() => clearTimeout(timer)}
/>

<span class="value" class:plain>
  {#if shown === null}<span aria-hidden="true">{"\u2022".repeat(8)}</span>{:else if plain}{shown}{:else}<SecretText value={shown} />{/if}
</span>
<IconButton
  icon={shown === null ? "eye" : "eye-off"}
  iconSize={14}
  label={shown === null ? t("Show %@", [name]) : t("Hide %@", [name])}
  onclick={toggle}
/>

<style>
  .value {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }
  .plain {
    white-space: pre-wrap;
  }
</style>
