<script lang="ts">
  // The overview of the Security view: one tile per problem kind that has logins, the clean kinds in
  // one quiet card, and a calm state when nothing is wrong. Everything is worked out by the backend
  // on this device; the tiles only count.
  import type { EntrySummary_Serialize } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { problemText, SECURITY_PROBLEMS } from "../lib/security";
  import { navigation, type SecurityFilter } from "../lib/stores/navigation.svelte";
  import Banner from "../lib/ui/Banner.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import EmptyState from "../lib/ui/EmptyState.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import PaneHeader from "../lib/ui/PaneHeader.svelte";
  import type { Duplicates } from "./duplicates.svelte";

  let {
    flagged,
    failed,
    duplicates,
    onchoose,
    onretry,
  }: {
    /** Every flagged login of the vault; `null` until known. */
    flagged: EntrySummary_Serialize[] | null;
    failed: boolean;
    duplicates: Duplicates;
    onchoose: (problem: SecurityFilter) => void;
    onretry: () => void;
  } = $props();

  const uid = $props.id();
  const anyFailed = $derived(failed || duplicates.loadFailed);
  // Drawn once both answers are in: a count that jumps from "all good" to something is worse than a blink.
  const ready = $derived((flagged !== null || failed) && (duplicates.groups !== null || duplicates.loadFailed));

  /** How many logins have the problem; `null` when that could not be worked out. */
  function countOf(problem: SecurityFilter): number | null {
    if (problem === "duplicates") return duplicates.memberIds?.size ?? null;
    return flagged?.filter((entry) => entry.flags.includes(problem)).length ?? null;
  }
  const problems = $derived(SECURITY_PROBLEMS.map((id) => ({ id, count: countOf(id), ...problemText(id) })));
  const found = $derived(problems.filter((problem) => (problem.count ?? 0) > 0));
  const clean = $derived(problems.filter((problem) => problem.count === 0));
</script>

<PaneHeader />
{#if ready}
  {#if found.length === 0 && !anyFailed}
    <div class="all-good" role="status" data-testid="security-clean">
      <EmptyState
        icon="security"
        text={t("No security issues found")}
        hint={t("No reused, weak or missing passwords, no insecure websites and no duplicates.")}
      />
    </div>
  {:else}
    <div class="content" data-testid="security-dashboard">
      <header>
        <h2 tabindex="-1">
          {#if flagged === null}{t("Security")}{:else if flagged.length === 0}{t("No logins need attention")}{:else}{t("%lld logins need attention", flagged.length)}{/if}
        </h2>
        <p>{t("Checked on this device. Nothing is sent anywhere.")}</p>
      </header>
      {#if anyFailed}
        <Banner role="alert">
          {t("Something went wrong")}
          {#snippet actions()}<Button size="small" onclick={onretry}>{t("Retry")}</Button>{/snippet}
        </Banner>
      {/if}
      {#if found.length > 0}
        <div class="tiles">
          {#each found as problem (problem.id)}
            {@const id = `${uid}-${problem.id}`}
            <button
              type="button"
              class="tile"
              data-problem={problem.id}
              aria-pressed={navigation.securityFilter === problem.id}
              aria-labelledby="{id}-label {id}-count"
              aria-describedby="{id}-sentence"
              onclick={() => onchoose(problem.id)}
            >
              <span class="top">
                <span class="icon"><Icon name={problem.icon} size={18} /></span>
                <span class="count" id="{id}-count">{problem.count}</span>
              </span>
              <span class="label" id="{id}-label">{problem.label}</span>
              <span class="sentence" id="{id}-sentence">{problem.sentence}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#if clean.length > 0}
        <Card heading={t("Nothing found")}>
          <ul data-testid="security-clean-kinds">
            {#each clean as problem (problem.id)}
              <li><Icon name="check" size={14} />{problem.label}</li>
            {/each}
          </ul>
        </Card>
      {/if}
    </div>
  {/if}
{/if}

<style>
  .content {
    width: 100%;
    max-width: calc(var(--content-width) + 2 * var(--space-8));
    margin: 0 auto;
    padding: var(--space-2) var(--space-8) var(--space-8);
  }
  header {
    margin-bottom: var(--space-7);
  }
  h2 {
    margin: 0;
    font-size: var(--font-size-title);
    font-weight: 650;
    line-height: 1.25;
  }
  header p {
    margin: var(--space-2) 0 0;
    color: var(--text-2);
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 230px), 1fr));
    gap: var(--space-5);
    margin-bottom: var(--space-7);
  }
  .tile {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    min-width: 0;
    padding: 14px;
    border: 0;
    border-radius: var(--radius-card);
    background: var(--card);
    box-shadow: 0 0 0 1px var(--separator);
    text-align: left;
    cursor: default;
    transition: background var(--motion-fast), box-shadow var(--motion-fast);
  }
  .tile:hover {
    background-image: linear-gradient(var(--hover), var(--hover));
  }
  .tile[aria-pressed="true"] {
    background-image: linear-gradient(var(--selected-tint), var(--selected-tint));
    box-shadow: 0 0 0 1.5px var(--accent);
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 10px;
  }
  .icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: var(--radius-row);
    background: var(--warning-bg);
    color: var(--warning);
  }
  .count {
    font-size: var(--font-size-title);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }
  .label {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .sentence {
    margin-top: var(--space-1);
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  li {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: 9px 14px;
  }
  li :global(svg) {
    flex: none;
    color: var(--accent);
  }
  .all-good {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 0 var(--space-8) var(--pane-header);
    text-align: center;
  }
</style>
