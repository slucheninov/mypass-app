<script lang="ts">
  // The review of a registration form proposal, before its login opens in the editor: every extra
  // value of the form with a checkbox (identity and address values ticked, a field the page
  // labelled itself unticked: see `keptByDefault`), and, when the form held an address the
  // vault has no Address entry for, "Also create an Address entry" (off by default). Nothing is
  // saved here: Continue reports the choice, the handler builds the editor model from it.
  import type { BrowserProposal_Serialize } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { keptByDefault, proposalFieldLabel } from "../lib/proposal-fields";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import Modal from "../lib/ui/Modal.svelte";

  let {
    proposal,
    onconfirm,
    oncancel,
  }: {
    proposal: BrowserProposal_Serialize;
    onconfirm: (keep: boolean[], withAddress: boolean) => void;
    oncancel: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let keep = $state(proposal.extraFields.map(keptByDefault));
  let withAddress = $state(false);
</script>

<Modal open={true} title={t("Review form fields")} subtitle={proposal.model.title} onclose={oncancel} width={460} focusDialog={true}>
  <p class="intro">{t("Choose the form fields to keep with the new login.")}</p>
  {#if proposal.extraFields.length > 0}
    <Card><ul data-testid="proposal-fields">
      {#each proposal.extraFields as field, i (i)}
        <li>
          <label>
            <input type="checkbox" bind:checked={keep[i]} />
            <span class="name">{proposalFieldLabel(field)}</span>
            <span class="value">{field.value}</span>
          </label>
        </li>
      {/each}
    </ul></Card>
  {/if}
  {#if proposal.address}
    <Card><label>
      <input type="checkbox" bind:checked={withAddress} />
      <span class="name">{t("Also create an Address entry")}</span>
      <span class="value">{proposal.address.title}</span>
    </label></Card>
  {/if}
  {#snippet footer()}
    <Button onclick={oncancel}>{t("Cancel")}</Button>
    <Button variant="primary" onclick={() => onconfirm([...keep], withAddress)}>{t("Continue")}</Button>
  {/snippet}
</Modal>

<style>
  .intro {
    margin: 0 0 var(--space-5);
    color: var(--text-2);
  }
  label {
    display: flex;
    align-items: center;
    gap: var(--space-5);
    min-height: 40px;
    padding: var(--space-2) 14px;
    box-sizing: border-box;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .value {
    flex: none;
    max-width: 50%;
    overflow: hidden;
    color: var(--text-2);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
