<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import { t } from "../lib/i18n/index.svelte";
  import { platform } from "../lib/platform.svelte";
  import { readPref, writePref } from "../lib/prefs";
  import IconButton from "../lib/ui/IconButton.svelte";
  import SplitPane from "../lib/ui/SplitPane.svelte";
  import WindowControls from "../lib/ui/WindowControls.svelte";
  import ListHeader from "./ListHeader.svelte";
  import GroupEditor, { type GroupEditorTarget } from "./GroupEditor.svelte";
  import ProposalHandler from "./ProposalHandler.svelte";
  import Sidebar from "./Sidebar.svelte";
  import VaultFooter from "./VaultFooter.svelte";

  let {
    list,
    detail,
    onimportcsv,
  }: {
    /** The entry list pane (312 px by default), under its header. */
    list?: Snippet;
    /** The detail or editor pane (the flexible one). */
    detail?: Snippet;
    /** The CSV import flow, reached from the "+" menu. */
    onimportcsv?: () => void;
  } = $props();

  const KEY = "layout.widths";
  const MIN: [number, number, number] = [180, 260, 360];
  const MAX = 640;
  const DEFAULT: [number, number] = [224, 312];

  const clampWidth = (value: unknown, min: number, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.round(Math.min(MAX, Math.max(min, value))) : fallback;

  /** Widths from local storage, each clamped to its pane minimum; anything unreadable gives the defaults. */
  function loadWidths(): [number, number] {
    try {
      const parsed: unknown = JSON.parse(readPref(KEY) ?? "null");
      if (Array.isArray(parsed)) return [clampWidth(parsed[0], MIN[0], DEFAULT[0]), clampWidth(parsed[1], MIN[1], DEFAULT[1])];
    } catch {
      // A broken value is the same as none.
    }
    return DEFAULT;
  }

  let widths = $state<[number, number]>(loadWidths());
  let editor = $state<GroupEditorTarget | null>(null);

  function resize(next: [number, number]) {
    widths = next;
    // What fits a narrow window is not what the user chose for a wide one.
    if (!narrow) writePref(KEY, JSON.stringify(next));
  }

  // ---- hiding the sidebar ---------------------------------------------------------------------

  const COLLAPSED_KEY = "layout.sidebarCollapsed";
  const uid = $props.id();
  const sidebarId = `sidebar-${uid}`;
  /** The user's choice, kept across restarts. */
  let chosenCollapsed = $state(readPref(COLLAPSED_KEY) === "true");

  // Below this width three panes do not fit, so the sidebar hides by itself. It can still be
  // opened for the moment; the stored choice is untouched and returns with the width.
  const NARROW = 900;
  let innerWidth = $state(window.innerWidth);
  const narrow = $derived(innerWidth < NARROW);
  let openWhileNarrow = $state(false);
  $effect(() => {
    if (narrow) return;
    untrack(() => {
      if (openWhileNarrow) openWhileNarrow = false;
      widths = loadWidths();
    });
  });
  const sidebarCollapsed = $derived(narrow ? !openWhileNarrow : chosenCollapsed);
  let toggleBox: HTMLElement | undefined = $state();

  // One shortcut per system, both free in the app and among the defaults of the global hotkeys:
  // Control-Command-S is the macOS convention (Mail, Notes), Ctrl+Shift+S elsewhere.
  const mac = $derived(platform.os === "macos");
  const shortcutLabel = $derived(mac ? "\u2303\u2318S" : "Ctrl+Shift+S");
  const shortcutAria = $derived(mac ? "Control+Meta+S" : "Control+Shift+S");

  function isToggleShortcut(e: KeyboardEvent): boolean {
    // `code` is the physical key, so a Cyrillic layout works the same.
    if (e.code !== "KeyS" || e.altKey) return false;
    return mac ? e.metaKey && e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey && !e.metaKey;
  }

  function setSidebarCollapsed(next: boolean) {
    if (next === sidebarCollapsed) return;
    if (narrow) openWhileNarrow = !next;
    else {
      chosenCollapsed = next;
      writePref(COLLAPSED_KEY, String(next));
    }
  }

  // However the sidebar goes (the toggle, the shortcut, a drag or a narrower window), the focus
  // moves from it or its separator to the list, or else the toggle, while both are still there: a
  // pane that turns inert with the focus inside drops it to the body.
  $effect.pre(() => {
    if (!sidebarCollapsed) return;
    untrack(() => {
      const active = document.activeElement;
      const inside =
        document.getElementById(sidebarId)?.contains(active) ||
        (active?.matches('[role="separator"]') && active.getAttribute("aria-controls") === sidebarId);
      if (!inside) return;
      const target =
        document.querySelector<HTMLElement>('[data-pane="list"] [role="listbox"]') ?? toggleBox?.querySelector("button");
      target?.focus();
    });
  });

  function onkeydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.repeat || !isToggleShortcut(e)) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    const target = e.target;
    if (
      target instanceof HTMLElement &&
      (target.matches("input, textarea") || target.isContentEditable) &&
      document.getElementById(sidebarId)?.contains(target)
    ) return;
    e.preventDefault();
    setSidebarCollapsed(!sidebarCollapsed);
  }
</script>

<svelte:window {onkeydown} bind:innerWidth />

<!-- No title bar of its own: the top strip of every pane drags the window. The insets keep the first
     visible pane clear of the traffic lights and the toggle, and the last one clear of the Windows
     caption buttons. -->
<div
  class="shell"
  class:collapsed={sidebarCollapsed}
  class:mac
  class:windows={platform.os === "windows"}
  style="--sidebar-width: {widths[0]}px"
  data-testid="vault-shell"
>
  <div class="sidebar-toggle" bind:this={toggleBox}>
    <IconButton
      icon="sidebar"
      iconSize={18}
      label={sidebarCollapsed ? t("Show sidebar") : t("Hide sidebar")}
      tooltip={`${sidebarCollapsed ? t("Show sidebar") : t("Hide sidebar")} (${shortcutLabel})`}
      expanded={!sidebarCollapsed}
      controls={sidebarId}
      keyshortcuts={shortcutAria}
      onclick={() => setSidebarCollapsed(!sidebarCollapsed)}
    />
  </div>
  <SplitPane
    {widths}
    min={MIN}
    onresize={resize}
    collapsed={sidebarCollapsed}
    oncollapse={setSidebarCollapsed}
    firstId={sidebarId}
  >
    {#snippet first()}
      <Sidebar
        onnewgroup={(parentId) => (editor = { mode: "create", parentId })}
        oneditgroup={(group) => (editor = { mode: "edit", ...group })}
      >
        {#snippet footer()}<VaultFooter />{/snippet}
      </Sidebar>
    {/snippet}
    {#snippet second()}
      <div class="list" data-pane="list" tabindex="-1">
        <ListHeader onnewgroup={(parentId) => (editor = { mode: "create", parentId })} {onimportcsv} />
        <div class="list-body">{@render list?.()}</div>
        <!-- With the sidebar hidden its bar moves here, so Lock and Settings stay one click away. -->
        {#if sidebarCollapsed}<VaultFooter />{/if}
      </div>
    {/snippet}
    {#snippet third()}
      <!-- Programmatic focus target for the entry list's Enter key (`[data-pane="detail"]`). -->
      <div class="detail" role="region" aria-label={t("Details")} tabindex="-1" data-pane="detail">{@render detail?.()}</div>
    {/snippet}
  </SplitPane>
  <!-- Last in the DOM: the Windows buttons come last in the tab order, at the right edge. -->
  {#if platform.os}<div class="controls"><WindowControls os={platform.os} /></div>{/if}
</div>

<!-- Browser bridge, main window only: both die with the unlocked stretch, so a lock closes them. -->
<ProposalHandler />

{#if editor}
  {#key editor}
    <GroupEditor target={editor} onclose={() => (editor = null)} />
  {/key}
{/if}

<style>
  .shell {
    /* The width of the traffic lights (macOS), and where the toggle goes when the sidebar is hidden. */
    --lights: 0px;
    --toggle-left: calc(var(--sidebar-width) - 38px);
    position: relative;
    height: 100%;
  }
  .mac {
    --lights: 80px;
  }
  .collapsed {
    --toggle-left: max(var(--lights), 10px);
  }
  .sidebar-toggle {
    position: absolute;
    top: 0;
    left: var(--toggle-left);
    z-index: 3;
    display: flex;
    align-items: center;
    height: var(--pane-header);
    transition: left 150ms ease;
  }
  .controls {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 2;
    height: var(--pane-header);
  }
  .windows .controls {
    right: 0;
    left: auto;
    height: 32px;
  }
  .list,
  .detail {
    height: 100%;
  }
  .list {
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  /* The pane header already has 16 px of its own. */
  .collapsed .list {
    --inset-left: calc(max(var(--lights), 10px) + 28px - 8px);
  }
  .list-body {
    flex: 1;
    min-height: 0;
  }
  .detail {
    overflow: auto;
    background: var(--canvas);
  }
  .windows .detail {
    --inset-right: 138px;
    /* For a header too narrow to stay beside the caption buttons: it starts under them. */
    --caption-height: 32px;
  }
  .detail:focus {
    outline: none;
  }
</style>
