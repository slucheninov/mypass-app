<script lang="ts" generics="T extends string | number">
  import Icon from "./Icon.svelte";

  // The native select under our own surface: the platform still draws the list of options and owns
  // the keyboard and screen-reader behaviour, only the closed control is styled.
  let {
    value,
    options,
    label,
    bare = false,
    disabled = false,
    onchange,
  }: {
    value: T;
    options: { value: T; label: string }[];
    label: string;
    /** The value of a stacked `FieldRow`: no box, the row shows the focus. */
    bare?: boolean;
    disabled?: boolean;
    onchange: (value: T) => void;
  } = $props();

  function handle(event: Event) {
    const picked = options[(event.currentTarget as HTMLSelectElement).selectedIndex];
    if (picked) onchange(picked.value);
  }
</script>

<span class="select" class:bare>
  <select aria-label={label} value={String(value)} {disabled} onchange={handle}>
    {#each options as option (option.value)}
      <option value={String(option.value)}>{option.label}</option>
    {/each}
  </select>
  <span class="chevron" aria-hidden="true"><Icon name="up-down" size={13} /></span>
</span>

<style>
  .select {
    position: relative;
    display: inline-flex;
    max-width: 100%;
  }
  select {
    appearance: none;
    -webkit-appearance: none;
    width: 100%;
    min-height: 28px;
    margin: 0;
    padding: 3px 26px 3px 10px;
    border: 0;
    border-radius: var(--radius);
    background: var(--control-bg);
    box-shadow: 0 0 0 1px var(--control-border);
    text-overflow: ellipsis;
    transition: background-color var(--motion-fast);
  }
  /* The list is drawn by the system: give it colours of its own, or a dark list inherits none. */
  option {
    background: var(--popover);
    color: var(--text);
  }
  select:hover:not(:disabled) {
    background-image: linear-gradient(var(--hover), var(--hover));
  }
  select:disabled {
    opacity: 0.45;
  }
  .chevron {
    position: absolute;
    top: 0;
    right: 8px;
    bottom: 0;
    display: flex;
    align-items: center;
    color: var(--text-2);
    pointer-events: none;
  }
  .bare {
    display: flex;
  }
  .bare select {
    min-height: 22px;
    padding: 0 22px 0 0;
    background: transparent;
    box-shadow: none;
    font-size: var(--font-size-value);
  }
  .bare select:hover:not(:disabled) {
    background-image: none;
  }
  .bare select:focus-visible {
    border-radius: 4px;
    outline-offset: 3px;
  }
  .bare .chevron {
    right: 0;
  }
</style>
