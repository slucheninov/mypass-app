<script lang="ts">
  // The fields of a person and the Address entries it links to, in order: the first linked address
  // is the default one the browser fills with the person. A link to an entry that is gone (deleted
  // or purged) is not shown, like in the detail; it is dropped the next time the list is changed.
  // The birth date is an ISO date from the date input; the backend validates it again on save.
  import { onMount } from "svelte";
  import { api } from "../../lib/api";
  import type { EntrySummary_Serialize, PersonDto } from "../../lib/bindings";
  import { t } from "../../lib/i18n/index.svelte";
  import Button from "../../lib/ui/Button.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import FieldPair from "../../lib/ui/FieldPair.svelte";
  import Icon from "../../lib/ui/Icon.svelte";
  import TextField from "../../lib/ui/TextField.svelte";

  let { person = $bindable(), birthDateError = null }: { person: PersonDto; birthDateError?: string | null } =
    $props();

  let addresses = $state<EntrySummary_Serialize[]>([]);
  let loaded = $state(false);

  onMount(() => {
    let live = true;
    api
      .entryList({ scope: { kind: "category", category: "addresses" }, search: "", sort: "title", order: "ascending" })
      .then((rows) => {
        if (live) addresses = rows;
      })
      .catch(() => {})
      .finally(() => {
        if (live) loaded = true;
      });
    return () => {
      live = false;
    };
  });

  const known = $derived(new Map(addresses.map((a) => [a.id, a])));
  const linked = $derived(
    person.addressIds.map((id) => known.get(id)).filter((a): a is EntrySummary_Serialize => a !== undefined),
  );
  const unlinked = $derived(addresses.filter((a) => !person.addressIds.includes(a.id)));

  function setLinks(ids: string[]) {
    person.addressIds = ids;
  }
  const linkedIds = () => linked.map((a) => a.id);

  function link(id: string) {
    setLinks([...linkedIds(), id]);
  }
  function unlink(id: string) {
    setLinks(linkedIds().filter((x) => x !== id));
  }
  function makeDefault(id: string) {
    setLinks([id, ...linkedIds().filter((x) => x !== id)]);
  }
</script>

<Card label={t("Person")}>
  <TextField bare label={t("Label")} bind:value={person.label} />
  <FieldPair>
    <TextField bare label={t("Given Name")} bind:value={person.givenName} autocomplete="given-name" />
    <TextField bare label={t("Middle name")} bind:value={person.middleName} autocomplete="additional-name" />
  </FieldPair>
  <TextField bare label={t("Family Name")} bind:value={person.familyName} autocomplete="family-name" />
  <TextField bare label={t("Email")} bind:value={person.email} autocomplete="email" inputmode="email" />
  <TextField bare label={t("Birth date")} type="date" bind:value={person.birthDate} autocomplete="bday" error={birthDateError} />
</Card>

{#snippet place(address: EntrySummary_Serialize)}
  <span class="glyph"><Icon name="address" /></span>
  <span class="name">
    <span class="title">{address.title}</span>
    {#if address.subtitle}<span class="sub">{address.subtitle}</span>{/if}
  </span>
{/snippet}

<section aria-label={t("Linked addresses")}>
  <Card heading={t("Linked addresses")} note={loaded && addresses.length === 0 ? t("Add an address first to link it here.") : undefined}>
    {#if linked.length === 0}
      <p class="none">{t("No linked addresses")}</p>
    {:else}
      <ul>
        {#each linked as address, index (address.id)}
          <li>
            {@render place(address)}
            {#if index === 0}
              <span class="badge">{t("Default")}</span>
            {:else}
              <Button variant="plain" size="small" onclick={() => makeDefault(address.id)} aria-label={t("Set {0} as default", [address.title])}>
                {t("Set as default")}
              </Button>
            {/if}
            <Button variant="plain" size="small" onclick={() => unlink(address.id)} aria-label={t("Unlink {0}", [address.title])}>
              {t("Unlink")}
            </Button>
          </li>
        {/each}
      </ul>
    {/if}
  </Card>
  {#if unlinked.length > 0}
    <Card heading={t("Other addresses")}>
      <ul>
        {#each unlinked as address (address.id)}
          <li>
            {@render place(address)}
            <Button size="small" onclick={() => link(address.id)} aria-label={t("Link {0}", [address.title])}>
              {t("Link address")}
            </Button>
          </li>
        {/each}
      </ul>
    </Card>
  {/if}
</section>

<style>
  li {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    min-height: 48px;
    padding: 6px 8px 6px 14px;
  }
  .glyph {
    display: flex;
    flex: none;
    color: var(--accent);
  }
  .name {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .title,
  .sub {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .none {
    margin: 0;
    padding: 11px 14px;
    color: var(--text-2);
  }
  .badge {
    padding: 1px 8px;
    border-radius: 9px;
    background: var(--selected-tint);
    color: var(--text);
    font-size: var(--font-size-xs);
    font-weight: 500;
  }
</style>
