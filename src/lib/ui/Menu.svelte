<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import MenuList from "./MenuList.svelte";
  import { fitInViewport, type MenuEntry } from "./menu";

  let {
    items,
    onselect,
    trigger,
    label,
    align = "start",
    compact = false,
  }: {
    items: MenuEntry[];
    onselect: (id: string) => void;
    trigger: Snippet;
    /** Accessible name and tooltip of the trigger button, already translated; required when the trigger has no text. */
    label?: string;
    /** Which edge of the trigger the popup lines up with: `end` for a trigger at the right of a pane. */
    align?: "start" | "end";
    /** A square trigger for one icon, the size of an `IconButton`. */
    compact?: boolean;
  } = $props();

  let open = $state(false);
  let root: HTMLElement | undefined = $state();
  let button: HTMLButtonElement | undefined = $state();

  async function close(restoreFocus: boolean) {
    open = false;
    if (restoreFocus) {
      await tick();
      button?.focus();
    }
  }

  function outside(event: Event) {
    if (open && root && event.target instanceof Node && !root.contains(event.target)) void close(false);
  }
</script>

<svelte:window onpointerdown={outside} />

<span class="menu-root" bind:this={root}>
  <button
    type="button"
    class="trigger"
    class:compact
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={label}
    title={label}
    bind:this={button}
    onclick={() => (open = !open)}
    onkeydown={(e) => {
      if (e.key === "ArrowDown" && !open) {
        e.preventDefault();
        open = true;
      }
    }}
  >
    {@render trigger()}
  </button>
  {#if open}
    <div class="popup" class:end={align === "end"} use:fitInViewport>
      <MenuList
        {items}
        onselect={async (id) => {
          // Focus goes back to the trigger BEFORE the action runs: an action that opens a dialog
          // then captures the trigger as its opener and moves focus inside, instead of the menu
          // taking focus back from the dialog afterwards.
          await close(true);
          onselect(id);
        }}
        onclose={() => void close(true)}
      />
    </div>
  {/if}
</span>

<style>
  .menu-root {
    position: relative;
    display: inline-flex;
    flex: none;
  }
  .trigger {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 28px;
    padding: 2px 8px;
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    transition: background var(--motion-fast), color var(--motion-fast);
  }
  .trigger:hover,
  .trigger[aria-expanded="true"] {
    background: var(--hover);
  }
  .compact {
    justify-content: center;
    width: 28px;
    padding: 0;
    color: var(--text-2);
  }
  .compact:hover,
  .compact[aria-expanded="true"] {
    color: var(--text);
  }
  .popup {
    position: absolute;
    top: 100%;
    left: 0;
    z-index: 50;
    margin-top: 4px;
  }
  .popup.end {
    right: 0;
    left: auto;
  }
</style>
