<script lang="ts">
  import Icon from "../lib/ui/Icon.svelte";
  import type { IconName } from "../lib/ui/icons";

  let {
    key, label, shortcut = "", icon, active, onclick, onhover,
  }: {
    key: string;
    label: string;
    shortcut?: string;
    icon?: IconName;
    active: boolean;
    onclick: () => void;
    onhover: () => void;
  } = $props();
</script>

<button
  type="button"
  role="menuitem"
  class="row"
  aria-label={label}
  data-menu-key={key}
  data-active={active ? "" : undefined}
  {onclick}
  onfocus={onhover}
  onpointerenter={onhover}
>
  {#if icon}<span class="icon"><Icon name={icon} /></span>{/if}
  <span class="label">{label}</span>
  {#if shortcut}<span class="shortcut" aria-hidden="true">{shortcut}</span>{/if}
</button>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    width: 100%;
    height: var(--row-height);
    padding: 0 9px;
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    font: inherit;
    text-align: left;
    cursor: default;
  }
  .row[data-active] {
    background: var(--accent);
    color: var(--accent-text);
    outline: none;
  }
  .label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .shortcut {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .shortcut,
  .icon {
    flex: none;
  }
  .icon {
    display: inline-flex;
    color: var(--accent);
  }
  .row[data-active] .icon,
  .row[data-active] .shortcut {
    color: inherit;
  }
</style>
