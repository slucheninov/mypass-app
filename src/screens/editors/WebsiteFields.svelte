<script lang="ts">
  // The websites of an entry as rows of a card, with the match mode under them. The first website
  // is the one the item opens and the generator reads rules from, so the order can be changed. The
  // owner decides what the rows are bound to: the edit model itself or a sheet's own copy.
  import { tick } from "svelte";
  import { t } from "../../lib/i18n/index.svelte";
  import AddRow from "../../lib/ui/AddRow.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import FieldRow from "../../lib/ui/FieldRow.svelte";
  import IconButton from "../../lib/ui/IconButton.svelte";
  import Select from "../../lib/ui/Select.svelte";
  import TextField from "../../lib/ui/TextField.svelte";

  let {
    urls = $bindable(),
    mode = $bindable(),
    heading,
  }: { urls: string[]; mode: string; heading?: string } = $props();

  let list: HTMLElement | undefined = $state();

  // The five modes in the spec's order, each with a one-line explanation.
  const modes = $derived([
    { value: "registrable-domain", label: t("Same site"), note: t("Offered on every page of the same site, subdomains included") },
    { value: "host", label: t("Same host"), note: t("Offered only on pages of exactly this host name") },
    { value: "starts-with", label: t("Starts with"), note: t("Offered on pages whose address begins with this one") },
    { value: "exact", label: t("Exact URL"), note: t("Offered only on this exact page address") },
    { value: "never", label: t("Never offer"), note: t("Never offered automatically; kept for reference") },
  ]);
  const note = $derived(modes.find((m) => m.value === mode)?.note ?? "");

  async function focusRow(i: number) {
    await tick();
    const inputs = list?.querySelectorAll("input");
    inputs?.[Math.min(i, inputs.length - 1)]?.focus();
  }

  function add() {
    urls.push("");
    void focusRow(urls.length - 1);
  }

  function remove(i: number) {
    urls.splice(i, 1);
    // The button that was pressed is gone: keep the keyboard in the list.
    if (urls.length > 0) void focusRow(i);
    else void tick().then(() => list?.querySelector("button")?.focus());
  }

  function move(i: number, by: -1 | 1) {
    const a = urls[i];
    const b = urls[i + by];
    if (a === undefined || b === undefined) return;
    urls[i] = b;
    urls[i + by] = a;
  }
</script>

<div bind:this={list}>
  <Card {heading} label={heading ? undefined : t("Websites")}>
    {#each urls as _, i (i)}
      <div class="site">
        <TextField bare label={t("Website")} bind:value={urls[i]!} inputmode="url" placeholder={"https://"} onenter={add}>
          {#snippet actions()}
            {#if urls.length > 1}
              <span class="order">
                <IconButton icon="chevron-up" iconSize={14} label={t("Move up")} disabled={i === 0} onclick={() => move(i, -1)} />
                <IconButton icon="chevron-down" iconSize={14} label={t("Move down")} disabled={i === urls.length - 1} onclick={() => move(i, 1)} />
              </span>
            {/if}
            <IconButton icon="trash" label={t("Remove website")} onclick={() => remove(i)} />
          {/snippet}
        </TextField>
      </div>
    {/each}
    <AddRow label={t("Add Website")} onclick={add} />
    <FieldRow label={t("Match mode")} layout="inline" hint={note} hintId="mode-explanation">
      <Select value={mode} options={modes} label={t("Match mode")} onchange={(v) => (mode = v)} />
    </FieldRow>
  </Card>
</div>

<style>
  .site {
    border-radius: inherit;
  }
  /* Ordering is rare: the arrows show while the row is hovered or holds the focus. */
  .order {
    display: flex;
    opacity: 0;
    transition: opacity var(--motion-fast);
  }
  .site:hover .order,
  .site:focus-within .order {
    opacity: 1;
  }
  @media (hover: none) {
    .order {
      opacity: 1;
    }
  }
</style>
