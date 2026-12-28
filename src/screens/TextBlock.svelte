<script lang="ts">
  // An address or a person as one formatted block, copied as a whole. A single line would only
  // repeat the row below it, so it is left out.
  import type { FieldRef } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import Card from "../lib/ui/Card.svelte";
  import DetailField from "./DetailField.svelte";

  let {
    entryId,
    label,
    lines,
    onlargetype,
  }: { entryId: string; label: string; lines: string[]; onlargetype: (field: FieldRef) => void } = $props();
</script>

{#if lines.length > 1}
  <Card {label}>
    <DetailField {label} {entryId} field={{ kind: "block" }} copyLabel={t("Copy all")} {onlargetype}>
      <span class="block" data-testid="text-block">{lines.join("\n")}</span>
    </DetailField>
  </Card>
{/if}

<style>
  .block {
    line-height: 1.5;
    white-space: pre-line;
  }
</style>
