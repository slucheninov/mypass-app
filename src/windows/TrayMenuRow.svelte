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
    gap: 7px;
    width: 100%;
    height: 24px;
    padding: 0 9px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    font: inherit;
    text-align: left;
    cursor: default;
  }
  .row[data-active] {
    background: var(--menu-accent);
    color: #fff;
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
    color: GrayText;
  }
  .shortcut,
  .icon {
    flex: none;
  }
  .icon {
    display: inline-flex;
  }
  .row[data-active] .shortcut {
    color: inherit;
  }
</style>
