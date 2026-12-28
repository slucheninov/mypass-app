<script lang="ts">
  // The four card fields. The number and the security code are drawn as dots until revealed, so
  // they are not readable over a shoulder while the card is edited.
  import type { CardEdit } from "../../lib/bindings";
  import { t } from "../../lib/i18n/index.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import FieldPair from "../../lib/ui/FieldPair.svelte";
  import TextField from "../../lib/ui/TextField.svelte";

  let { card = $bindable() }: { card: CardEdit } = $props();
</script>

<Card label={t("Card")}>
  <TextField bare secret label={t("Number")} bind:value={card.number} inputmode="numeric" />
  <TextField bare label={t("Cardholder name")} bind:value={card.holder} />
  <FieldPair>
    <TextField bare label={t("Expiry")} bind:value={card.expiry} placeholder={t("MM/YY")} />
    <TextField bare secret label={t("Security code")} bind:value={card.cvv} inputmode="numeric" />
  </FieldPair>
</Card>
