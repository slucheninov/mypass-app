<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  type Props = {
    variant?: "primary" | "secondary" | "danger" | "danger-quiet" | "plain";
    /** `small` fits inside a field row. */
    size?: "regular" | "small";
    disabled?: boolean;
    type?: "button" | "submit";
    onclick?: (event: MouseEvent) => void;
    children: Snippet;
  } & Omit<HTMLButtonAttributes, "onclick" | "children" | "type" | "disabled">;

  let { variant = "secondary", size = "regular", disabled = false, type = "button", onclick, children, class: className = "", ...rest }: Props = $props();
</script>

<button {...rest} class="btn {variant} {size} {className}" {type} {disabled} {onclick}>
  {@render children()}
</button>

<style>
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-3);
    min-height: 28px;
    padding: 3px 13px;
    border: 0;
    border-radius: var(--radius);
    background: var(--card);
    box-shadow: 0 0 0 1px var(--separator);
    color: var(--text);
    font-weight: 500;
    cursor: default;
    transition: background var(--motion-fast), box-shadow var(--motion-fast);
  }
  /* The hover is a layer over the button's own surface, so it reads on every background. */
  .btn:hover:not(:disabled) {
    background-image: linear-gradient(var(--hover), var(--hover));
  }
  .btn:active:not(:disabled) {
    background-image: linear-gradient(var(--selected), var(--selected));
  }
  .btn:disabled {
    opacity: 0.45;
  }
  .small {
    min-height: 24px;
    padding: 1px 10px;
    font-size: var(--font-size-sm);
  }
  .primary {
    background: var(--accent);
    box-shadow: none;
    color: var(--accent-text);
  }
  .danger {
    background: var(--danger);
    box-shadow: none;
    color: var(--danger-text);
  }
  .danger-quiet {
    color: var(--danger);
  }
  .plain {
    background: transparent;
    box-shadow: none;
  }
</style>
