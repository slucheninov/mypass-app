<script lang="ts">
  import type { Snippet } from "svelte";
  import Button from "./Button.svelte";
  import Icon from "./Icon.svelte";
  import type { IconName } from "./icons";

  // An empty pane: a small glyph, one sentence and at most one useful action.
  let {
    icon,
    text,
    hint,
    action,
    onaction,
    glyph,
  }: {
    icon?: IconName;
    text: string;
    /** A second, muted line. */
    hint?: string | null;
    /** The label of the one action, already translated. */
    action?: string | null;
    onaction?: () => void;
    /** Replaces the icon (a group's emoji, the vault's key). */
    glyph?: Snippet;
  } = $props();
</script>

<div class="glyph" aria-hidden="true">
  {#if glyph}{@render glyph()}{:else if icon}<Icon name={icon} size={28} stroke={1.2} />{/if}
</div>
<p class="text" data-part="heading">{text}</p>
{#if hint}<p class="hint">{hint}</p>{/if}
{#if action}<div class="action"><Button onclick={() => onaction?.()}>{action}</Button></div>{/if}

<style>
  .glyph {
    display: flex;
    margin-bottom: var(--space-4);
    color: var(--text-2);
  }
  .text {
    margin: 0;
    max-width: 100%;
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .hint {
    max-width: 100%;
    margin: var(--space-1) 0 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
  }
  .action {
    margin-top: var(--space-5);
  }
</style>
