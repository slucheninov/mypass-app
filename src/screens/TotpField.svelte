<script lang="ts">
  // The one-time code row: the code (meant to be shown; the secret stays in Rust) and the ring.
  import { api } from "../lib/api";
  import type { FieldRef } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import { createLiveCodes, groupedCode } from "../lib/totp.svelte";
  import DetailField from "./DetailField.svelte";
  import TotpRing from "./TotpRing.svelte";

  let { entryId, onlargetype }: { entryId: string; onlargetype: (field: FieldRef) => void } = $props();

  const codes = createLiveCodes((ids) => Promise.all(ids.map((id) => api.entryTotp(id))), (e) => toasts.reportError(e));
  $effect(() => codes.watch(entryId));
  const live = $derived(codes.get(entryId));
</script>

<DetailField label={t("One-time code")} {entryId} field={{ kind: "totp" }} copyable={live !== null} {onlargetype}>
  {#if live}<span class="code">{groupedCode(live.code)}</span>{/if}
  {#snippet status()}
    {#if live}<TotpRing remaining={live.remaining} period={live.period} />{/if}
  {/snippet}
</DetailField>

<style>
  .code {
    font-family: var(--mono);
    font-size: 20px;
    font-variant-numeric: tabular-nums;
    letter-spacing: 1.5px;
    line-height: 1.25;
    word-spacing: -0.35em;
  }
</style>
