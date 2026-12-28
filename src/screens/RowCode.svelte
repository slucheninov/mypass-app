<script lang="ts">
  // The live code of one list row in the Codes view; the list owns the poll behind it. The row is
  // an option of a listbox, so this is a pointer shortcut, not a nested control; the keyboard
  // copies the code through the row's menu.
  import { t } from "../lib/i18n/index.svelte";
  import { groupedCode, type LiveCodes } from "../lib/totp.svelte";
  import TotpRing from "./TotpRing.svelte";

  let { entryId, codes, oncopy }: { entryId: string; codes: LiveCodes; oncopy: () => void } = $props();

  // A row whose secret is damaged just shows no code; the detail pane reports the error.
  const live = $derived(codes.get(entryId));
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<span class="code" data-testid="row-code" title={t("Click to copy")} use:codes.whileVisible={entryId} onclick={() => live && oncopy()}>
  {#if live}
    {groupedCode(live.code)}<TotpRing remaining={live.remaining} period={live.period} size={16} decorative />
  {/if}
</span>

<style>
  .code {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 7px;
    justify-content: flex-end;
    /* The room of six digits and the ring, so the title does not move while a code is replaced. */
    min-width: 100px;
    min-height: 28px;
    padding: 0 7px;
    border-radius: var(--radius);
    color: var(--text);
    font-family: var(--mono);
    font-size: var(--font-size-value);
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.3px;
    word-spacing: -0.3em;
    cursor: pointer;
  }
  .code:hover {
    background: var(--hover);
  }
</style>
