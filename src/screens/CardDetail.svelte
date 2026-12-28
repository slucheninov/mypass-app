<script lang="ts">
  // A payment card: holder, expiry, the number as `•••• 1111` and the security code, both
  // revealed only on request through `entry_reveal` into the entry's reveal group.
  import { onDestroy, untrack } from "svelte";
  import type { CardDto, FieldRef } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import type { RevealGroup } from "../lib/secret.svelte";
  import DetailField from "./DetailField.svelte";
  import Card from "../lib/ui/Card.svelte";

  let {
    entryId,
    card,
    group,
    onlargetype,
  }: { entryId: string; card: CardDto; group: RevealGroup; onlargetype: (field: FieldRef) => void } = $props();

  // A member belongs to this mount; the owner never swaps the group under a mounted row.
  const number = untrack(() => group.create());
  const cvv = untrack(() => group.create());
  onDestroy(() => number.hide());
  onDestroy(() => cvv.hide());
</script>

{#if card.numberLast4 !== "" || card.holder !== "" || card.expiry !== "" || card.hasCvv}
  <Card label={t("Card")}>
    {#if card.numberLast4 !== ""}
      <DetailField
        label={t("Card number")}
        {entryId}
        field={{ kind: "cardNumber" }}
        secret={number}
        mask={`•••• ${card.numberLast4}`}
        largeTypeAfterReveal
        {onlargetype}
      />
    {/if}
    {#if card.holder !== ""}
      <DetailField label={t("Cardholder")} {entryId} field={{ kind: "cardHolder" }} text={card.holder} {onlargetype} />
    {/if}
    {#if card.expiry !== ""}
      <DetailField label={t("Expires")} {entryId} field={{ kind: "cardExpiry" }} text={card.expiry} {onlargetype} />
    {/if}
    {#if card.hasCvv}
      <!-- Three dots whatever the length, so the mask says nothing about the code. -->
      <DetailField
        label={t("Security code")}
        {entryId}
        field={{ kind: "cardCvv" }}
        secret={cvv}
        mask="•••"
        largeTypeAfterReveal
        {onlargetype}
      />
    {/if}
  </Card>
{/if}
