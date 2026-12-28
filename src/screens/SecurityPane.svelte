<script lang="ts">
  // The detail pane of the Security view while neither an entry nor an editor is open: the dashboard,
  // or the comparison of possible duplicates. It stays mounted behind an entry, so the chosen pair is
  // still there on the way back; what it draws (revealed values included) goes as soon as it is
  // covered. The owner keys it by the lock epoch.
  import { onMount, tick } from "svelte";
  import { api } from "../lib/api";
  import { events, type EntrySummary_Serialize } from "../lib/bindings";
  import { lockGuard } from "../lib/lock-guard";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation, type SecurityFilter } from "../lib/stores/navigation.svelte";
  import { quietly } from "../lib/unlisten";
  import { Duplicates } from "./duplicates.svelte";
  import PossibleDuplicates from "./PossibleDuplicates.svelte";
  import SecurityDashboard from "./SecurityDashboard.svelte";

  const duplicates = new Duplicates();
  const sameUnlock = lockGuard();
  const covered = $derived(navigation.editing || navigation.selectedId !== null);
  const comparing = $derived(navigation.securityFilter === "duplicates");

  // Every flagged login, whatever the list is searched or narrowed to: the counts are the vault's.
  let flagged = $state.raw<EntrySummary_Serialize[] | null>(null);
  let failed = $state(false);
  let mounted = false;
  let generation = 0;
  let pane: HTMLElement | undefined = $state();

  async function loadFlagged() {
    const mine = ++generation;
    const current = () => mounted && mine === generation && sameUnlock() && navigation.inSecurity;
    try {
      const rows = await api.entryList({
        scope: { kind: "category", category: "security" },
        search: "",
        sort: "title",
        order: "ascending",
      });
      if (!current()) return;
      flagged = rows;
      failed = false;
    } catch {
      if (current()) failed = true;
    }
  }

  function refresh() {
    void loadFlagged();
    void duplicates.refresh();
  }

  onMount(() => {
    mounted = true;
    let off: (() => void) | undefined;
    void events.vaultChanged.listen(refresh).then(
      (unlisten) => {
        off = unlisten;
        if (mounted) refresh();
        else quietly(unlisten);
      },
      () => refresh(),
    );
    return () => {
      mounted = false;
      duplicates.destroy();
      if (off) quietly(off);
    };
  });

  // A confirmation never waits behind an entry, an editor or the dashboard.
  $effect(() => {
    if (covered || !comparing || navigation.editModel !== null) duplicates.review = null;
  });

  async function choose(problem: SecurityFilter) {
    const next = navigation.securityFilter === problem ? null : problem;
    entries.setSecurityFilter(next);
    await tick();
    // The next step is in the comparison or in the narrowed list; pressing a tile again stays put.
    if (next === "duplicates") pane?.querySelector<HTMLElement>("h2")?.focus();
    else if (next !== null) {
      const list = document.querySelector<HTMLElement>('[data-pane="list"]');
      (list?.querySelector<HTMLElement>('[role="listbox"]') ?? list)?.focus();
    }
  }

  async function toOverview() {
    entries.setSecurityFilter(null);
    await tick();
    (pane?.querySelector<HTMLElement>('[data-problem="duplicates"]') ?? pane?.querySelector<HTMLElement>("h2"))?.focus();
  }
</script>

{#if !covered}
  <div class="pane" bind:this={pane}>
    {#if comparing}
      <PossibleDuplicates {duplicates} onback={() => void toOverview()} />
    {:else}
      <SecurityDashboard {flagged} {failed} {duplicates} onchoose={(problem) => void choose(problem)} onretry={refresh} />
    {/if}
  </div>
{/if}

<style>
  .pane {
    display: flex;
    flex-direction: column;
    min-height: 100%;
  }
</style>
