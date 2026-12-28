<script lang="ts">
  // The field rows of a login: username, password, one-time code, websites, the passkey chip.
  // Secrets are members of the entry's reveal group; a website opens only for http(s).
  import { onDestroy, untrack } from "svelte";
  import type { EntryDetailDto_Serialize, FieldRef } from "../lib/bindings";
  import { formatDate } from "../lib/i18n/format";
  import { t } from "../lib/i18n/index.svelte";
  import type { RevealGroup } from "../lib/secret.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import FieldRow from "../lib/ui/FieldRow.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import ProviderMark from "../lib/ui/ProviderMark.svelte";
  import { signInMethodName } from "../lib/sign-in";
  import { webLinks } from "../lib/ui/web-links";
  import { webUrl } from "../lib/web-url";
  import DetailField from "./DetailField.svelte";
  import PasskeyPopover from "./PasskeyPopover.svelte";
  import TotpField from "./TotpField.svelte";

  let {
    detail,
    group,
    onlargetype,
    onchangewebsite,
  }: {
    detail: EntryDetailDto_Serialize;
    group: RevealGroup;
    onlargetype: (field: FieldRef) => void;
    onchangewebsite: () => void;
  } = $props();

  const password = untrack(() => group.create());
  onDestroy(() => password.hide());
  const entryId = $derived(detail.id);
  let passkeyOpen = $state(false);
</script>

{#if detail.username !== "" || detail.hasPassword || detail.totpPeriod !== null || detail.passkey || detail.signIn}
  <Card label={t("Login")}>
    {#if detail.username !== ""}
      <DetailField label={t("Username")} {entryId} field={{ kind: "username" }} text={detail.username} {onlargetype} />
    {/if}
    {#if detail.hasPassword}
      <DetailField label={t("Password")} {entryId} field={{ kind: "password" }} secret={password} colored {onlargetype} />
    {/if}
    {#if detail.totpPeriod !== null}
      <TotpField {entryId} {onlargetype} />
    {/if}
    {#if detail.passkey}
      {@const passkey = detail.passkey}
      <div class="passkey" role="group" aria-label={t("Passkey")}>
        <FieldRow label={t("Passkey")}>
          <span class="added"><Icon name="passkey" size={14} />{#if !passkey.usable}{t("Damaged passkey")}{:else if passkey.created !== null}{t("Added %@", [formatDate(passkey.created)])}{:else}{t("Added")}{/if}</span>
          {#snippet actions()}
            {#if passkey.usable}
              <Button variant="plain" size="small" aria-label={t("Show passkey details")} aria-expanded={passkeyOpen} onclick={() => (passkeyOpen = !passkeyOpen)}>
                {t("Show")}
              </Button>
            {/if}
          {/snippet}
        </FieldRow>
        {#if passkeyOpen && passkey.usable}
          <PasskeyPopover {entryId} context="detail" onclose={() => (passkeyOpen = false)} />
        {:else if !passkey.usable}
          <p class="note">{t("Remove this passkey by editing the entry.")}</p>
        {/if}
      </div>
    {/if}
    {#if detail.signIn}
      {@const signIn = detail.signIn}
      <div role="group" aria-label={t("Sign-in method")} data-testid="sign-in-method">
        <FieldRow label={t("Sign-in method")}>
          <span class="added"
            ><ProviderMark provider={signIn.provider} />{signInMethodName(signIn.provider)}{#if signIn.lastUsed != null}<span class="muted"
                >{t("Last used %@", [formatDate(signIn.lastUsed)])}</span
              >{/if}</span
          >
        </FieldRow>
      </div>
    {/if}
  </Card>
{/if}
{#if detail.urls.length > 0}
  <!-- The rows show hosts only; the whole address is the tooltip and what gets copied. -->
  <div use:webLinks data-testid="websites">
    <Card label={t("Websites")}>
      {#each detail.urls as raw, i (i)}
        {@const url = webUrl(raw)}
        <DetailField
          label={t("Website")}
          {entryId}
          field={{ kind: "urlAt", index: i }}
          text={url === null ? raw : new URL(url).host}
          title={raw}
          {onlargetype}
        >
          {#snippet extra()}
            {#if i === 0}
              <Button variant="plain" size="small" onclick={onchangewebsite}>{t("Change…")}</Button>
            {/if}
            {#if url !== null}
              <a class="open" href={url} aria-label={`${t("Open website")} ${raw}`} title={t("Open website")}>
                <Icon name="external" />
              </a>
            {/if}
          {/snippet}
        </DetailField>
      {/each}
    </Card>
  </div>
{/if}

<style>
  .open {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: var(--radius);
    color: var(--text-2);
  }
  .open:hover {
    background: var(--hover);
    color: var(--text);
  }
  .added {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .muted {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .note {
    margin: 0;
    padding: 0 14px 10px;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
</style>
