<script lang="ts">
  // One withheld value in the comparison of two logins. It is asked for on an explicit click and
  // forgotten on hide, lock, a hidden window, a minute without the window in front, and as soon as
  // the comparison moves on (the owner keys it by the exact version of the entry). Both sides of a
  // row may be open at once: comparing them is the point.
  import { onDestroy, onMount } from "svelte";
  import { api } from "../lib/api";
  import type { DuplicateEntryVersion, FieldRef } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { createRevealed, onWindowHidden } from "../lib/secret.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import SecretText from "./SecretText.svelte";

  let { entryId, field, name, version, current, plain = false }: {
    entryId: string;
    field: FieldRef;
    version: DuplicateEntryVersion;
    current: () => boolean;
    /** What the value is and whose, for the button's accessible name. */
    name: string;
    /** Prose, not a password: no monospace and no coloured digits. */
    plain?: boolean;
  } = $props();

  const BLUR_HIDE_MS = 60_000;
  const secret = createRevealed();
  const shown = $derived(secret.value);
  let pending = $state(false);
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function hide() {
    generation++;
    pending = false;
    secret.hide();
  }

  onMount(() => onWindowHidden(hide));
  onDestroy(() => {
    clearTimeout(timer);
    hide();
  });

  function toggle() {
    if (shown !== null || pending) {
      hide();
      return;
    }
    if (!current() || document.visibilityState === "hidden") return;
    const mine = ++generation;
    pending = true;
    void toasts.guard(async () => {
      try {
        await secret.reveal(async () => {
          const value = await api.entryReveal(entryId, field, version);
          if (!current()) hide();
          return value;
        });
      } catch (error) {
        if (mine === generation && current()) throw error;
      } finally {
        if (mine === generation) pending = false;
      }
    });
  }
</script>

<svelte:window
  onblur={() => {
    clearTimeout(timer);
    timer = setTimeout(hide, BLUR_HIDE_MS);
  }}
  onfocus={() => clearTimeout(timer)}
/>

<span class="value" class:plain>
  {#if shown === null}<span aria-hidden="true">{"\u2022".repeat(8)}</span>{:else if plain}{shown}{:else}<SecretText value={shown} />{/if}
</span>
<IconButton
  icon={shown === null && !pending ? "eye" : "eye-off"}
  iconSize={14}
  label={shown === null && !pending ? t("Show %@", [name]) : t("Hide %@", [name])}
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
