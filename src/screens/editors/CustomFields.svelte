<script lang="ts">
  // The user-defined fields of an entry as rows of a card: the name above the value, like the
  // detail shows them, a Protected switch and Remove. A protected value is drawn as dots with a
  // reveal; the rows are edited in place through `fields`.
  import { onMount, tick } from "svelte";
  import type { CustomFieldEdit } from "../../lib/bindings";
  import { t } from "../../lib/i18n/index.svelte";
  import { onWindowHidden } from "../../lib/secret.svelte";
  import AddRow from "../../lib/ui/AddRow.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import IconButton from "../../lib/ui/IconButton.svelte";
  import Toggle from "../../lib/ui/Toggle.svelte";

  let { fields = $bindable() }: { fields: CustomFieldEdit[] } = $props();

  let list: HTMLElement | undefined = $state();
  /** The one protected field whose value is readable, by position. */
  let shown = $state<number | null>(null);
  onMount(() => onWindowHidden(() => (shown = null)));

  async function add() {
    fields.push({ key: "", value: "", protected: false });
    await tick();
    const names = list?.querySelectorAll<HTMLInputElement>("input.name");
    names?.[names.length - 1]?.focus();
  }

  async function remove(i: number) {
    fields.splice(i, 1);
    shown = null;
    await tick();
    const names = list?.querySelectorAll<HTMLInputElement>("input.name");
    (names?.[Math.min(i, names.length - 1)] ?? list?.querySelector("button"))?.focus();
  }
</script>

<div bind:this={list}>
  <Card heading={t("Custom fields")}>
    {#each fields as field, i (i)}
      <div class="row" role="group" aria-label={field.key.trim() === "" ? t("Custom field") : field.key}>
        <div class="inputs">
          <input
            class="name"
            type="text"
            aria-label={t("Field name")}
            placeholder={t("Field name")}
            bind:value={field.key}
            autocomplete="off"
            spellcheck="false"
          />
          <input
            class="value"
            class:mono={field.protected && shown === i}
            type={field.protected && shown !== i ? "password" : "text"}
            aria-label={t("Field value")}
            placeholder={t("Field value")}
            bind:value={field.value}
            autocomplete="off"
            spellcheck="false"
          />
        </div>
        {#if field.protected}
          <IconButton
            icon={shown === i ? "eye-off" : "eye"}
            label={shown === i ? t("Hide") : t("Reveal")}
            onclick={() => (shown = shown === i ? null : i)}
          />
        {/if}
        <span class="protect">
          <span aria-hidden="true">{t("Protected")}</span>
          <Toggle
            checked={field.protected}
            label={t("Protected")}
            onchange={(v) => {
              field.protected = v;
              if (shown === i) shown = null;
            }}
          />
        </span>
        <IconButton icon="trash" label={t("Remove")} onclick={() => void remove(i)} />
      </div>
    {/each}
    <AddRow label={t("Add field")} onclick={() => void add()} />
  </Card>
</div>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    min-height: 52px;
    padding: 6px 8px 6px 10px;
    border-radius: inherit;
  }
  .inputs {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  input {
    width: 100%;
    min-width: 0;
    padding: 1px 4px;
    border: 0;
    border-radius: 4px;
    outline-offset: 0;
    background: transparent;
    color: var(--text);
    font-size: var(--font-size-value);
    line-height: 20px;
  }
  .name {
    color: var(--text-2);
    font-size: var(--font-size-xs);
    line-height: 16px;
  }
  .mono {
    font-family: var(--mono);
    font-size: var(--font-size-md);
  }
  input::placeholder {
    color: var(--text-2);
    opacity: 1;
  }
  .protect {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-3);
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
</style>
