<script lang="ts">
  import UpdateBanner from "../screens/UpdateBanner.svelte";
  import StorageBanner from "../screens/StorageBanner.svelte";
  // The main window. Until the first session answer arrives nothing is drawn (no flash of the
  // unlock screen for an already open vault).
  import { onMount } from "svelte";
  import { startEventBridge } from "../lib/stores/events";
  import { session } from "../lib/stores/session.svelte";
  import ToastHost from "../lib/ui/ToastHost.svelte";
  import OpenGuardHost from "../screens/OpenGuardHost.svelte";
  import OpenVaultSheet from "../screens/OpenVaultSheet.svelte";
  import PairingCodeSheet from "../screens/PairingCodeSheet.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import DetailEmpty from "../screens/DetailEmpty.svelte";
  import EntryDetail from "../screens/EntryDetail.svelte";
  import EntryEditor from "../screens/EntryEditor.svelte";
  import EntryList from "../screens/EntryList.svelte";
  import History from "../screens/History.svelte";
  import ImportDialog from "../screens/ImportDialog.svelte";
  import SecurityPane from "../screens/SecurityPane.svelte";
  import Shell from "../screens/Shell.svelte";
  import Unlock from "../screens/Unlock.svelte";

  /** Keeps the toasts above the bars: their height is published as `--toast-bottom`. */
  function raisesToasts(node: HTMLElement) {
    const root = document.documentElement;
    const publish = () => root.style.setProperty("--toast-bottom", `${node.offsetHeight}px`);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publish);
    observer?.observe(node);
    return {
      destroy() {
        observer?.disconnect();
        root.style.removeProperty("--toast-bottom");
      },
    };
  }

  // The backend's events (clipboard cleared, new entry, hotkey conflicts) as UI.
  onMount(() => startEventBridge());

  // The CSV import dialog belongs to one unlocked stretch; it closes itself on a lock.
  let importing = $state(false);
  // One primitive per unlocked stretch and vault: a save-state change replaces `session.status`
  // (a new object) but leaves this value alone, so it must not close the dialog.
  const importScope = $derived(session.status.state === "unlocked" ? (session.status.vaultPath ?? "") : null);
  $effect(() => {
    // A lock or a vault switch destroys the dialog; the flag must not survive to open it again.
    void importScope;
    importing = false;
  });

  // The history modal belongs to the selected entry of one unlocked stretch: another selection, a
  // lock, or an editor opening (a restore must never land under unsaved edits) closes it.
  // It also belongs to the vault it was opened in: the path is captured with the id.
  let historyId = $state<string | null>(null);
  let historyVault: string | null = null;
  $effect(() => {
    if (
      historyId !== null &&
      (session.status.state !== "unlocked" ||
        session.status.vaultPath !== historyVault ||
        navigation.selectedId !== historyId ||
        (navigation.presentation !== "browse" && navigation.editModel !== null))
    ) {
      historyId = null;
    }
  });
</script>

<main data-testid="main-app">
  <div class="stage">
    {#if session.loaded}
      {#if session.status.state === "unlocked"}
        <!-- Keyed by vault: a switch while unlocked drops every piece of component-local state. -->
        {#key session.status.vaultPath}
          <Shell onimportcsv={() => (importing = true)}>
            {#snippet list()}<EntryList />{/snippet}
            {#snippet detail()}
              {#if navigation.inSecurity}
                <!-- Kept behind an open entry or editor; a lock drops the pair and every revealed value. -->
                {#key session.lockEpoch}<SecurityPane />{/key}
              {/if}
              {#if navigation.presentation !== "browse" && navigation.editModel}
                <!-- One editor per model; selecting another row or scope leaves it open. -->
                {#key navigation.editModel}<EntryEditor bind:model={navigation.editModel} />{/key}
              {:else if navigation.selectedId !== null}
                <!-- Keyed by id: every revealed value and dialog of a pane dies with its selection. -->
                {#key navigation.selectedId}<EntryDetail id={navigation.selectedId} onopenhistory={(id) => {
                  historyVault = session.status.vaultPath;
                  historyId = id;
                }} />{/key}
              {:else if !navigation.inSecurity}
                <DetailEmpty />
              {/if}
            {/snippet}
          </Shell>
          {#if importing}
            <ImportDialog onclose={() => (importing = false)} />
          {/if}
          {#if historyId !== null}
            <History entryId={historyId} open={true} onclose={() => (historyId = null)} />
          {/if}
        {/key}
      {:else}
        <Unlock />
      {/if}
    {/if}
  </div>
  <!-- At the bottom edge, so a message never pushes the panes away from the traffic lights. -->
  <div class="bars" use:raisesToasts>
    <UpdateBanner />
    <StorageBanner />
  </div>
</main>
<PairingCodeSheet />
{#if session.pendingOpenPath !== null}
  <OpenVaultSheet path={session.pendingOpenPath} onclose={() => session.clearPendingOpen()} />
{/if}
<!-- After the sheets, so a warning is drawn above a dialog that is still open. -->
<OpenGuardHost />
<ToastHost />

<style>
  main {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  .stage {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .bars {
    flex: none;
  }
</style>
