<script lang="ts">
  import type { Snippet } from "svelte";

  // A grouped card: a rounded surface that holds `FieldRow`s (or any rows) with hairlines between
  // them. The same card serves the detail pane, the editors and the settings panes.
  let {
    heading,
    label,
    actions,
    note,
    children,
  }: {
    /** A small caption above the card, already translated; it also names the group. */
    heading?: string;
    /** Accessible name of a card without a visible heading. */
    label?: string;
    /** Buttons at the right end of the caption line. */
    actions?: Snippet;
    /** One muted explanation under the card. */
    note?: string;
    children: Snippet;
  } = $props();

  const uid = $props.id();
</script>

<section
  class="group"
  role={heading || label ? "group" : "presentation"}
  aria-labelledby={heading ? `card-${uid}` : undefined}
  aria-label={heading ? undefined : label}
>
  {#if heading || actions}
    <div class="caption">
      {#if heading}<h3 id="card-{uid}">{heading}</h3>{/if}
      {@render actions?.()}
    </div>
  {/if}
  <div class="card" data-part="card">{@render children()}</div>
  {#if note}<p class="note">{note}</p>{/if}
</section>

<style>
  .group {
    margin: 0 0 14px;
  }
  .caption {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    min-height: 26px;
    padding: 0 14px var(--space-1);
  }
  h3 {
    margin: 0;
    color: var(--text-2);
    font-size: var(--font-size-xs);
    font-weight: 600;
  }
  .card {
    border-radius: var(--radius-card);
    background: var(--card);
    box-shadow: 0 0 0 1px var(--separator);
  }
  /* A list inside a card: its items are rows like any other. */
  .card > :global(ul) {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .card > :global(ul > li) {
    border-radius: 10px;
  }
  /* The hairline belongs to the later row, inset at the left like the text. The card draws it, so a
     row can be a `FieldRow`, a wrapper around one or any other element. */
  .card > :global(* + *:not(.context)),
  .card > :global(ul > li + li) {
    background-image: linear-gradient(var(--separator), var(--separator));
    background-position: 14px 0;
    background-repeat: no-repeat;
    background-size: 100% 1px;
  }
  /* No `overflow: hidden`: a menu or a popover of a row may leave the card. */
  .card > :global(:first-child) {
    border-top-left-radius: var(--radius-card);
    border-top-right-radius: var(--radius-card);
  }
  .card > :global(:last-child) {
    border-bottom-right-radius: var(--radius-card);
    border-bottom-left-radius: var(--radius-card);
  }
  .note {
    margin: var(--space-3) 14px 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
</style>
