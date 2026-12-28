<script lang="ts">
  // The welcome screen offers recent vaults and create / open / find. The locked screen shows
  // the vault card with the master password field. The password is an uncontrolled input read
  // once on submit and emptied at once; it is never kept in state.
  import { onMount } from "svelte";
  import { events } from "../lib/bindings";
  import { device } from "../lib/stores/device.svelte";
  import { api } from "../lib/api";
  import type { RecentVaultDto } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { openVaultAtPath, openVaultFromDialog } from "../lib/open-flow";
  import { session } from "../lib/stores/session.svelte";
  import Button from "../lib/ui/Button.svelte";
  import AppIcon from "../lib/ui/AppIcon.svelte";
  import Card from "../lib/ui/Card.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import CreateVault from "./CreateVault.svelte";
  import FindVaults from "./FindVaults.svelte";
  import UnlockCard from "./UnlockCard.svelte";
  import VaultLocation from "./VaultLocation.svelte";

  onMount(() => {
    let active = true;
    let off: (() => void) | undefined;
    const consume = async () => {
      if (await api.deviceUnlockConsumeExtensionRequest()) {
        if (await device.refreshOffer() && active) await device.unlock(true);
      }
    };
    void events.unlockRequestedEvent.listen(() => void consume().catch(() => {})).then(unlisten => {
      if (!active) return unlisten();
      off = unlisten;
      void consume().catch(() => {});
    }).catch(() => {});
    return () => { active = false; off?.(); };
  });

  let showCreate = $state(false);
  let showFind = $state(false);
  let recents = $state<RecentVaultDto[]>([]);

  const status = $derived(session.status);
  const path = $derived(status.vaultPath ?? "");
  const featured = $derived(status.state === "noVault" ? recents.find((r) => r.exists) : undefined);
  const others = $derived(recents.filter((r) => r.path !== (featured?.path ?? status.vaultPath)));

  let recentsRequest = 0;

  async function loadRecents(): Promise<void> {
    const mine = ++recentsRequest;
    let list: RecentVaultDto[] = [];
    try {
      list = await api.vaultRecent();
    } catch {
      // An unreadable list is shown as empty.
    }
    // An older answer never overwrites a newer one.
    if (mine === recentsRequest) recents = list;
  }

  // Reload when the screen changes, including a switch between locked vaults.
  const recentsScope = $derived(
    status.state === "locked" ? `locked:${path}` : status.state === "noVault" ? "noVault" : null,
  );
  $effect(() => {
    if (recentsScope === null) return;
    void loadRecents();
  });

  async function forget(recent: RecentVaultDto): Promise<void> {
    try {
      await api.vaultForget(recent.path);
    } catch {
      // The list below is refreshed either way.
    }
    await loadRecents();
  }
</script>

{#snippet vaultNames(name: string, path: string, exists: boolean)}
  <span class="tile" class:missing={!exists}><Icon name="vault" size={18} /></span>
  <span class="names">
    <span class="name">{name}</span>
    <span class="folder">{#if exists}<VaultLocation {path} />{:else}{t("File not found")}{/if}</span>
  </span>
{/snippet}

{#snippet recentList()}
  {#if others.length > 0}
    <section class="recents">
      <Card heading={t("Recent vaults")} level={2}>
        <ul aria-label={t("Recent vaults")}>
          {#each others as recent (recent.path)}
            <li class:gone={!recent.exists}>
              {#if recent.exists}
                <button type="button" class="recent" onclick={() => void openVaultAtPath(recent.path)}>
                  {@render vaultNames(recent.fileName, recent.path, true)}
                </button>
              {:else}
                <span class="recent">{@render vaultNames(recent.fileName, recent.path, false)}</span>
              {/if}
              <span class="forget"><IconButton icon="close" iconSize={13} label={t("Remove from list")} onclick={() => void forget(recent)} /></span>
            </li>
          {/each}
        </ul>
      </Card>
    </section>
  {/if}
{/snippet}

<div class="screen" data-testid="unlock-screen">
  {#if status.state === "noVault"}
    <section class="hero">
      <AppIcon size={72} />
      <h1>{t("MyPass")}</h1>
      {#if recents.length === 0}
        <p class="intro">{t("Your passwords, passkeys and cards in one encrypted file that stays yours.")}</p>
      {/if}
      {#if featured}
        {@const recent = featured}
        <button type="button" class="featured" onclick={() => void openVaultAtPath(recent.path)}>
          {@render vaultNames(recent.fileName, recent.path, true)}
          <span class="open">{t("Open")}</span>
        </button>
      {/if}
      {@render recentList()}
      <div class="actions" class:first={recents.length === 0}>
        <Button variant={recents.length > 0 ? "secondary" : "primary"} onclick={() => (showCreate = true)}>{t("Create vault")}</Button>
        <Button onclick={() => void openVaultFromDialog()}>{t("Open existing vault")}</Button>
        <Button onclick={() => (showFind = true)}>{t("Find vault files")}</Button>
      </div>
    </section>
  {:else}
    <UnlockCard />
    <div class="below">
      {@render recentList()}
      <Button variant="plain" onclick={() => void openVaultFromDialog()}>{t("Open another vault…")}</Button>
    </div>
  {/if}
</div>

{#if showCreate}<CreateVault onclose={() => (showCreate = false)} />{/if}
{#if showFind}<FindVaults onclose={() => (showFind = false)} />{/if}

<style>
  .screen {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-8);
    box-sizing: border-box;
    min-height: 100%;
    padding: 48px 24px 32px;
    background: var(--canvas);
  }
  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-6);
    width: min(400px, 100%);
  }
  .hero h1 {
    margin: 0;
    font-size: var(--font-size-title);
    font-weight: 650;
    letter-spacing: -0.2px;
  }
  .intro {
    max-width: 300px;
    margin: -4px 0 var(--space-4);
    color: var(--text-2);
    text-align: center;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--space-4);
  }
  /* The first run: one thing to do, the other ways in under it. */
  .first {
    flex-direction: column;
    width: min(260px, 100%);
  }
  .first :global(.btn) {
    min-height: 34px;
  }
  .below {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: min(360px, 100%);
  }
  .recents {
    width: 100%;
  }
  .featured {
    display: flex;
    align-items: center;
    gap: var(--space-5);
    width: 100%;
    margin-top: var(--space-4);
    padding: 11px 14px;
    border: 0;
    border-radius: var(--radius-card);
    background: var(--card);
    box-shadow: 0 0 0 1px var(--separator);
    color: var(--text);
    text-align: left;
    transition: background-image var(--motion-fast);
  }
  .featured:hover {
    background-image: linear-gradient(var(--hover), var(--hover));
  }
  .open {
    flex: none;
    padding: 5px 13px;
    border-radius: var(--radius);
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 500;
  }
  .tile {
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: var(--selected-tint);
    color: var(--accent);
  }
  .tile.missing {
    background: var(--hover);
    color: var(--text-2);
  }
  li {
    display: flex;
    align-items: center;
    padding-right: 8px;
  }
  .recent {
    display: flex;
    flex: 1;
    align-items: center;
    gap: var(--space-5);
    min-width: 0;
    min-height: 50px;
    padding: 7px 8px 7px 14px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--text);
    text-align: left;
  }
  li:has(button.recent:hover) {
    background-color: var(--hover);
  }
  .forget {
    opacity: 0;
    transition: opacity var(--motion-fast);
  }
  li:hover .forget,
  li:focus-within .forget,
  .gone .forget {
    opacity: 1;
  }
  @media (hover: none) {
    .forget {
      opacity: 1;
    }
  }
  .names {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .name {
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .gone .name {
    color: var(--text-2);
  }
  .folder {
    color: var(--text-2);
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
  }
</style>
