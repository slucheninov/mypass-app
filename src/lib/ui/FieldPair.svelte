<script lang="ts">
  import type { Snippet } from "svelte";

  // Two short fields that share one row of a card (city and postcode, expiry and code).
  let { children }: { children: Snippet } = $props();
</script>

<div class="pair">{@render children()}</div>

<style>
  .pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    border-radius: inherit;
  }
  .pair > :global(* + *) {
    background-image: linear-gradient(var(--separator), var(--separator));
    background-position: 0 0;
    background-repeat: no-repeat;
    background-size: 1px 100%;
  }
</style>
