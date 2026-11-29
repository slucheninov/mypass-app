<script lang="ts">
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { onMount } from "svelte";
  import { api } from "../lib/api";
  import { t } from "../lib/i18n/index.svelte";
  import { platform } from "../lib/platform.svelte";
  import { onWindowHidden } from "../lib/secret.svelte";
  import { formatShortcut } from "../lib/shortcuts";
  import { session } from "../lib/stores/session.svelte";
  import { settings } from "../lib/stores/settings.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import ToastHost from "../lib/ui/ToastHost.svelte";
  import { quietly } from "../lib/unlisten";
  import UnlockCard from "../screens/UnlockCard.svelte";
  import TrayMenuRow from "./TrayMenuRow.svelte";
  import TrayUpdateRow from "./TrayUpdateRow.svelte";

  let highlight = $state<string | null>(null);
  let card: UnlockCard | undefined = $state();
  let panel: HTMLElement;
  let menu: HTMLElement | undefined = $state();

  const unlocked = $derived(session.status.state === "unlocked");
  const noVault = $derived(session.status.state === "noVault");
  const lockShortcut = $derived(formatShortcut(settings.public?.shortcutLock ?? "", platform.os));
  const showShortcut = $derived(formatShortcut(settings.public?.shortcutShow ?? "", platform.os));
  const primaryModifier = $derived(platform.os === "macos" ? "metaKey" : "ctrlKey");
  const settingsShortcut = $derived(primaryModifier === "metaKey" ? "⌘," : "Ctrl+,");
  const quitShortcut = $derived(primaryModifier === "metaKey" ? "⌘Q" : "Ctrl+Q");

  function clearOnHide(): void {
    highlight = null;
    card?.clear();
  }

  function hide(): void {
    clearOnHide();
    void toasts.guard(() => api.trayPanelHide());
  }

  onMount(() => {
    const root = document.documentElement;
    root.dataset.material = "solid";
    // WebView2 shares its preferred colour scheme across the app's webviews.
    // The tray follows its own native window theme.
    root.dataset.theme = "light";
    let gone = false;
    let offTheme: (() => void) | undefined;
    void (async () => {
      const win = getCurrentWindow();
      let changed = false;
      const unlisten = await win.onThemeChanged(({ payload }) => {
        if (gone) return;
        changed = true;
        root.dataset.theme = payload;
      });
      if (gone) {
        quietly(unlisten);
        return;
      }
      offTheme = unlisten;
      const theme = await win.theme();
      if (!gone && !changed && theme) root.dataset.theme = theme;
    })().catch(() => {});
    let frame = 0;
    const fit = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const height = Math.max(1, Math.ceil(panel.scrollHeight));
        void api.trayPanelFit(height).then((material) => {
          if (!gone) root.dataset.material = material;
        }).catch(() => {});
      });
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(panel);
    fit();

    const onFocus = () => {
      fit();
      if (!unlocked) card?.focus();
    };
    const offHidden = onWindowHidden(clearOnHide);
    // WebView2 does not always report visibility changes when the native host hides the window.
    window.addEventListener("blur", clearOnHide);
    window.addEventListener("focus", onFocus);
    return () => {
      gone = true;
      observer?.disconnect();
      cancelAnimationFrame(frame);
      delete root.dataset.material;
      delete root.dataset.theme;
      if (offTheme) quietly(offTheme);
      offHidden();
      window.removeEventListener("blur", clearOnHide);
      window.removeEventListener("focus", onFocus);
    };
  });

  function menuRows(): HTMLButtonElement[] {
    return Array.from(menu?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? []);
  }

  const showMain = () => void toasts.guard(() => api.appShowMain());
  const lock = () => void toasts.guard(() => session.lock());
  const openSettings = () => void toasts.guard(() => api.appOpenSettings());
  const quit = () => void toasts.guard(() => api.appQuit());

  function onKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      hide();
      return;
    }
    if (event[primaryModifier] && !event.altKey && !event.shiftKey) {
      if (event.key === "," || event.key.toLowerCase() === "q") {
        event.preventDefault();
        if (!event.repeat) (event.key === "," ? openSettings : quit)();
      }
      return;
    }
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable]")) return;
    if (!menu || event.metaKey || event.ctrlKey || event.altKey) return;

    const rows = menuRows();
    if (rows.length === 0) return;
    const index = rows.findIndex((row) => row.dataset.menuKey === highlight);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown"
        ? (index + 1) % rows.length
        : (index <= 0 ? rows.length - 1 : index - 1);
      const row = rows[next];
      highlight = row?.dataset.menuKey ?? null;
      row?.focus();
    } else if (event.key === "Enter") {
      const row = rows[index];
      if (row) {
        event.preventDefault();
        if (!event.repeat) row.click();
      }
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<main class="panel" data-testid="tray-panel" bind:this={panel} onpointerleave={() => (highlight = null)}>
  {#if noVault}
    <p class="empty">{t("No vault is open")}</p>
  {:else if !unlocked}
    <UnlockCard bind:this={card} compact />
  {/if}
  <div role="menu" aria-label={t("MyPass")} bind:this={menu}>
    <TrayUpdateRow active={highlight === "update"} onhover={() => (highlight = "update")} />
    {#if !unlocked}<hr />{/if}
    {#if unlocked || noVault}
      <TrayMenuRow key="open" label={t("Open MyPass")} icon="window" shortcut={showShortcut} active={highlight === "open"} onhover={() => (highlight = "open")} onclick={showMain} />
    {/if}
    {#if unlocked}
      <TrayMenuRow key="lock" label={t("Lock")} icon="lock" shortcut={lockShortcut} active={highlight === "lock"} onhover={() => (highlight = "lock")} onclick={lock} />
    {/if}
    <TrayMenuRow key="settings" label={t("Settings…")} icon="gear" shortcut={settingsShortcut} active={highlight === "settings"} onhover={() => (highlight = "settings")} onclick={openSettings} />
    <hr />
    <TrayMenuRow key="quit" label={t("Quit")} icon="power" shortcut={quitShortcut} active={highlight === "quit"} onhover={() => (highlight = "quit")} onclick={quit} />
  </div>
</main>
<ToastHost />

<style>
  :global(html[data-material]) {
    overflow-y: auto;
    scrollbar-width: thin;
  }
  :global(html[data-material="native"] body) {
    background: transparent;
  }
  :global(html[data-material="solid"] body) {
    background: Canvas;
  }
  .panel {
    --menu-accent: #0a64d6;
    padding: 5px;
    border-radius: 12px;
    background: transparent;
    color: CanvasText;
    font: 13px system-ui, sans-serif;
  }
  @supports (color: Highlight) {
    .panel { --menu-accent: Highlight; }
  }
  @supports (color: AccentColor) {
    .panel { --menu-accent: AccentColor; }
  }
  .empty {
    margin: 0;
    padding: 5px 9px;
    color: GrayText;
  }
  hr {
    height: 1px;
    margin: 4px 9px;
    border: 0;
    background: color-mix(in srgb, CanvasText 12%, transparent);
  }
</style>
