<script lang="ts">
  // The live code of one list row in the Codes view, fetched only while the row is on screen. The
  // row is an option of a listbox, so this is a pointer shortcut, not a nested control; the
  // keyboard copies the code through the row's menu.
  import { t } from "../lib/i18n/index.svelte";
  import { createLiveCode, groupedCode } from "../lib/totp.svelte";
  import TotpRing from "./TotpRing.svelte";

  let { entryId, oncopy }: { entryId: string; oncopy: () => void } = $props();

  // A row whose secret is damaged just shows no code; the detail pane reports the error.
  const live = createLiveCode(() => entryId);

  function whileVisible(node: HTMLElement) {
    if (typeof IntersectionObserver === "undefined") {
      live.start();
      return { destroy: live.stop };
    }
    let visible = false;
    const observer = new IntersectionObserver((records) => {
      const now = records[records.length - 1]?.isIntersecting ?? false;
      if (now === visible) return;
      visible = now;
      if (now) live.start();
      else live.stop();
    });
    observer.observe(node);
    return {
      destroy() {
        observer.disconnect();
        live.stop();
      },
    };
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<span class="code" data-testid="row-code" title={t("Click to copy")} use:whileVisible onclick={() => live.code !== null && oncopy()}>
  {#if live.code !== null}
    {groupedCode(live.code)}<TotpRing remaining={live.remaining} period={live.period} size={16} decorative />
  {/if}
</span>

<style>
  .code {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 7px;
    min-width: 24px;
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
