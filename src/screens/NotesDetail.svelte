<script lang="ts">
  // The notes of an entry: hidden behind "Reveal notes" until clicked. The text comes through
  // `entry_reveal` into a member of the entry's reveal group (so it excludes every other revealed
  // value), is rendered as sanitised markdown, and is dropped on the group's rules (selection
  // change, lock, window hide or minimise) and after 60 s of the window being blurred.
  import { onDestroy, untrack } from "svelte";
  import { api } from "../lib/api";
  import { t } from "../lib/i18n/index.svelte";
  import type { RevealGroup } from "../lib/secret.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import MarkdownView from "./MarkdownView.svelte";

  let { entryId, group }: { entryId: string; group: RevealGroup } = $props();

  const BLUR_HIDE_MS = 60_000;
  const secret = untrack(() => group.create());
  onDestroy(() => secret.hide());
  let blurTimer: ReturnType<typeof setTimeout> | null = null;

  const toggle = () =>
    toasts.guard(async () => {
      if (secret.value !== null) secret.hide();
      else await secret.reveal(() => api.entryReveal(entryId, { kind: "notesBody" }));
    });

  function clearBlurTimer() {
    if (blurTimer !== null) clearTimeout(blurTimer);
    blurTimer = null;
  }
  function onblur() {
    clearBlurTimer();
    blurTimer = setTimeout(() => {
      blurTimer = null;
      secret.hide();
    }, BLUR_HIDE_MS);
  }
  onDestroy(() => {
    clearBlurTimer();
    secret.hide();
  });
</script>

<svelte:window {onblur} onfocus={clearBlurTimer} />

<Card heading={t("Protected notes")}>
  {#snippet actions()}
    <Button variant="plain" size="small" onclick={toggle}>{secret.value === null ? t("Reveal notes") : t("Hide notes")}</Button>
  {/snippet}
  <div class="body">
    {#if secret.value !== null}
      <MarkdownView source={secret.value} />
    {:else}
      <span class="mask" aria-hidden="true">••••••••••••</span>
    {/if}
  </div>
</Card>

<style>
  .body {
    padding: 11px 14px;
    font-size: var(--font-size-value);
  }
  .mask {
    color: var(--text-2);
    font-family: var(--mono);
    letter-spacing: 0.3px;
  }
</style>
