<script lang="ts">
  import type { Snippet } from "svelte";

  // One setting: its name (and an explanation under it) on the left, the control on the right. A
  // row of a `Card`, which draws the hairline above it. Buttons that do not fit wrap below.
  let { label, children, hint }: { label: string; children: Snippet; hint?: Snippet } = $props();
</script>

<div class="row">
  <div class="text">
    <div class="label">{label}</div>
    {#if hint}<div class="hint">{@render hint()}</div>{/if}
  </div>
  <div class="control">{@render children()}</div>
</div>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    box-sizing: border-box;
    min-height: 44px;
    padding: 7px 14px;
  }
  .text {
    flex: 1;
    min-width: 0;
  }
  .label {
    overflow-wrap: break-word;
  }
  .hint {
    color: var(--text-2);
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
  }
  /* `:empty` does not match the comments and spaces a snippet leaves, so the margin sits on content. */
  .hint :global(p) {
    margin: var(--space-1) 0 0;
  }
  .control {
    display: flex;
    flex: none;
    align-items: center;
    max-width: 62%;
  }
</style>
