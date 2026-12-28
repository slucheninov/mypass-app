<script lang="ts">
  // The value of a field row. The button is stretched over the whole row, so a click anywhere on
  // the row (its own buttons aside) copies.
  import type { Snippet } from "svelte";
  import { t } from "../lib/i18n/index.svelte";

  let {
    onclick,
    children,
    tabindex,
    title,
  }: { onclick: () => void; children: Snippet; tabindex?: number; title?: string } = $props();
</script>

<button type="button" class="value" title={title ?? t("Click to copy")} {tabindex} {onclick}>
  {@render children()}
</button>

<style>
  .value {
    max-width: 100%;
    min-height: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .value::after {
    content: "";
    position: absolute;
    inset: 0;
  }
</style>
