<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  // A calm inline message: `warning` on the warning surface with its glyph, `info` on the card
  // surface. `actions` holds the text buttons at the right end.
  let {
    tone = "warning",
    role,
    children,
    actions,
  }: { tone?: "warning" | "info"; role?: "status" | "alert"; children: Snippet; actions?: Snippet } = $props();
</script>

<div class="banner {tone}" {role} data-testid="banner">
  {#if tone === "warning"}<Icon name="warning" />{/if}
  <div class="text">{@render children()}</div>
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
</div>

<style>
  .banner {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 14px;
    padding: 9px 14px;
    border-radius: var(--radius-card);
  }
  .warning {
    background: var(--warning-bg);
    color: var(--warning);
  }
  .info {
    background: var(--card);
    box-shadow: 0 0 0 1px var(--separator);
  }
  .text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .text :global(p) {
    margin: 0;
  }
  .actions {
    display: flex;
    flex: none;
    gap: var(--space-2);
  }
  .warning .actions :global(.btn) {
    color: var(--warning);
    font-weight: 600;
  }
</style>
