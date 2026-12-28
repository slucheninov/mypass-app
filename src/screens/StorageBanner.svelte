<script lang="ts">
  import { sync } from "../lib/stores/sync.svelte";
  import { t } from "../lib/i18n/index.svelte";
  import Banner from "../lib/ui/Banner.svelte";

  /** `inset`: among the cards of a settings pane; otherwise a strip along the edge of the window. */
  let { inset = false }: { inset?: boolean } = $props();
</script>
{#if sync.storage.fallbackActive || sync.storage.cacheAhead}
  {#if inset}
    <Banner role="status">{t("iCloud Drive is not available. Working from a local copy; changes will be merged when it comes back.")}</Banner>
  {:else}
    <p role="status" class="fallback">{t("iCloud Drive is not available. Working from a local copy; changes will be merged when it comes back.")}</p>
  {/if}
{/if}
{#if sync.storage.downloading}
  {#if inset}
    <Banner tone="info" role="status">{t("Waiting for iCloud to download your vault…")}</Banner>
  {:else}
    <p role="status">{t("Waiting for iCloud to download your vault…")}</p>
  {/if}
{/if}
<style>
  p {
    margin: 0;
    padding: 8px 16px;
    border-top: var(--sep);
    background: var(--card);
  }
  .fallback {
    background: var(--warning-bg);
    color: var(--warning);
  }
</style>
