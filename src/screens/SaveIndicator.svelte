<script lang="ts">
  import { t } from "../lib/i18n/index.svelte";
  import { session } from "../lib/stores/session.svelte";
  import Icon from "../lib/ui/Icon.svelte";

  const state = $derived(session.status.save.state);
</script>

<!-- The live region stays in the DOM so a change is announced; idle shows nothing. A save takes a
     moment, so it is only a quiet dot; a failure is a glyph that stays. -->
<span class="indicator" role="status" data-testid="save-indicator" data-state={state}>
  {#if state === "pending" || state === "saving"}
    <span class="dot" title={t("Saving…")}><span class="sr-only">{t("Saving…")}</span></span>
  {:else if state === "failed"}
    <span class="failed" role="img" aria-label={t("Saving failed. MyPass will retry.")} title={t("Saving failed. MyPass will retry.")}>
      <Icon name="warning" />
    </span>
  {/if}
</span>

<style>
  .indicator {
    display: inline-flex;
    flex: none;
    align-items: center;
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-2);
  }
  .failed {
    display: inline-flex;
    color: var(--danger);
  }
</style>
