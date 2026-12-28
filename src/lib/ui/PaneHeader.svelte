<script lang="ts">
  import type { Snippet } from "svelte";

  // The top strip of a pane. It is part of the window's title bar: empty space drags the window,
  // and the insets keep its content clear of the traffic lights (left, the first visible pane) and
  // of the Windows caption buttons (right, the last pane). The shell sets the insets.
  let { children, label }: { children?: Snippet; label?: string } = $props();
</script>

<div class="pane-header" role={label ? "group" : undefined} aria-label={label} data-tauri-drag-region>
  {@render children?.()}
</div>

<style>
  .pane-header {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    height: var(--pane-header);
    padding-right: calc(14px + var(--inset-right, 0px));
    padding-left: calc(16px + var(--inset-left, 0px));
  }
</style>
