<script lang="ts">
  import Icon from "./Icon.svelte";
  import type { IconName } from "./icons";

  // The last row of a card that holds a list: one button over the whole row that adds the next item.
  let { label, icon = "plus", onclick }: { label: string; icon?: IconName; onclick: () => void } = $props();
</script>

<button type="button" class="add-row" {onclick}><Icon name={icon} size={14} />{label}</button>

<style>
  .add-row {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    width: 100%;
    min-height: 40px;
    padding: 6px 14px;
    border: 0;
    border-radius: inherit;
    background-color: transparent;
    color: var(--accent);
    font-weight: 500;
    text-align: left;
    transition: background-color var(--motion-fast);
  }
  .add-row:hover {
    background-color: var(--hover);
  }
  .add-row:focus-visible {
    outline-offset: -2px;
    border-radius: 10px;
  }
</style>
