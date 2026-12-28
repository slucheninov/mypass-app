<script lang="ts">
  import type { Snippet } from "svelte";

  // One row of a `Card`. `stacked` puts a small label above the value (the detail pane, inline
  // inputs of the editors); `inline` puts the label left and a control right (settings). The
  // card draws the hairlines between its rows.
  let {
    label,
    children,
    actions,
    status,
    layout = "stacked",
    controlId,
    hint,
    hintId,
    quietActions = false,
    hoverable = false,
  }: {
    label: string;
    children: Snippet;
    /** Buttons at the right end. */
    actions?: Snippet;
    /** Something to look at after the actions, never quiet (a countdown, a confirmation). */
    status?: Snippet;
    layout?: "stacked" | "inline";
    /** The id of the control in `children`: the label then belongs to it. */
    controlId?: string;
    /** One muted line under the value (or under the label of an inline row). */
    hint?: string;
    /** `data-testid` of the hint. */
    hintId?: string;
    /** Draw the actions only while the row is hovered or holds focus; they stay in the tab order
     *  and the accessibility tree. */
    quietActions?: boolean;
    /** The whole row answers the pointer (click to copy), so it shows a hover. */
    hoverable?: boolean;
  } = $props();
</script>

<div class="field-row {layout}" class:hoverable class:quiet={quietActions}>
  <div class="text">
    {#if controlId}<label class="label" for={controlId}>{label}</label>{:else}<div class="label">{label}</div>{/if}
    {#if layout === "inline" && hint}<p class="hint" data-testid={hintId}>{hint}</p>{/if}
    {#if layout === "stacked"}
      <div class="value">{@render children()}</div>
      {#if hint}<p class="hint" data-testid={hintId}>{hint}</p>{/if}
    {/if}
  </div>
  {#if layout === "inline"}<div class="control">{@render children()}</div>{/if}
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
  {#if status}<div class="status">{@render status()}</div>{/if}
</div>

<style>
  .field-row {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--space-4);
    min-height: 52px;
    padding: 8px 14px;
    border-radius: inherit;
    transition: background-color var(--motion-fast);
  }
  .inline {
    min-height: 44px;
  }
  .hoverable:hover {
    background-color: var(--hover);
  }
  .text {
    flex: 1;
    min-width: 0;
  }
  .label {
    display: block;
    color: var(--text-2);
    font-size: var(--font-size-xs);
    line-height: 1.35;
  }
  .inline .label {
    color: var(--text);
    font-size: var(--font-size-md);
  }
  .value {
    min-width: 0;
    font-size: var(--font-size-value);
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }
  .hint {
    margin: 2px 0 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .control {
    display: flex;
    align-items: center;
    flex: none;
    max-width: 60%;
  }
  .actions {
    position: relative; /* above a value button stretched over the row */
    z-index: 1;
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
  }
  /* A plain button at the end lines its text up with the inset of the card, not its own box. */
  .actions:last-child {
    margin-right: -6px;
  }
  .status {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-3);
    pointer-events: none;
  }
  .status:empty {
    display: none;
  }
  .quiet .actions {
    opacity: 0;
    transition: opacity var(--motion-fast);
  }
  .quiet:hover .actions,
  .quiet:focus-within .actions {
    opacity: 1;
  }
  @media (hover: none) {
    .quiet .actions {
      opacity: 1;
    }
  }
</style>
