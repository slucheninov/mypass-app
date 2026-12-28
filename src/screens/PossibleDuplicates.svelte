<script lang="ts">
  // Two logins that look like the same account, side by side: the one to keep on the left, the one
  // that goes to Deleted on the right, every field that differs marked. One pair at a time. The
  // backend names what differs in the values a detail withholds; a value itself is shown only after
  // a click.
  import { tick, untrack } from "svelte";
  import { api } from "../lib/api";
  import type { DuplicateDifferencesDto, DuplicateMemberDto, EntryDetailDto_Serialize, EntryMergeRequest, FieldRef } from "../lib/bindings";
  import { formatDate } from "../lib/i18n/format";
  import { t } from "../lib/i18n/index.svelte";
  import { lockGuard } from "../lib/lock-guard";
  import { signInMethodName } from "../lib/sign-in";
  import { navigation } from "../lib/stores/navigation.svelte";
  import Avatar from "../lib/ui/Avatar.svelte";
  import Banner from "../lib/ui/Banner.svelte";
  import Button from "../lib/ui/Button.svelte";
  import EmptyState from "../lib/ui/EmptyState.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import Modal from "../lib/ui/Modal.svelte";
  import PaneHeader from "../lib/ui/PaneHeader.svelte";
  import Select from "../lib/ui/Select.svelte";
  import CompareSecret from "./CompareSecret.svelte";
  import { memberOptions, requestKey, type Duplicates } from "./duplicates.svelte";

  let { duplicates, onback }: { duplicates: Duplicates; onback: () => void } = $props();

  type Side = "keeper" | "donor";
  type Cell = { text: string } | { secret: FieldRef; plain?: boolean } | null;
  type Row = { key: string; label: string; differs: boolean; keeper: Cell; donor: Cell };
  type Pair = { key: string; keeper: EntryDetailDto_Serialize; donor: EntryDetailDto_Serialize; differences: DuplicateDifferencesDto };
  const SIDES: readonly Side[] = ["keeper", "donor"];

  const uid = $props.id();
  const headingId = `possible-duplicates-${uid}`;
  const editorOpen = $derived(navigation.editModel !== null);
  const sameUnlock = lockGuard();
  const groups = $derived(duplicates.groups);
  const group = $derived(duplicates.group);
  const options = $derived(group ? memberOptions(group) : []);
  const members = $derived.by((): Record<Side, DuplicateMemberDto> | null => {
    const keeper = group?.members.find((m) => m.id === group.keeperId);
    const donor = group?.members.find((m) => m.id === group.donorId);
    return keeper && donor ? { keeper, donor } : null;
  });
  const titles = $derived({
    keeper: options.find((o) => o.value === group?.keeperId)?.label ?? "",
    donor: options.find((o) => o.value === group?.donorId)?.label ?? "",
  });
  /** Names the exact versions on show, so an edit or a sync replaces what was read before. */
  const request = $derived(members ? duplicates.requestFor(members.keeper, members.donor) : null);
  const pairKey = $derived(request && group ? `${group.key}:${requestKey(request)}` : null);

  let heading: HTMLElement | undefined = $state();
  let pair = $state.raw<Pair | null>(null);
  let pairFailed = $state(false);
  let generation = 0;
  const current = $derived(!duplicates.refreshing && pair?.key === pairKey ? pair : null);
  const visible = (key: string) => key === pairKey && sameUnlock() && !duplicates.refreshing
    && navigation.inSecurity && navigation.securityFilter === "duplicates"
    && navigation.selectedId === null && !editorOpen;

  function versionFor(pair: EntryMergeRequest, side: Side) {
    return { sessionRef: pair.sessionRef, revision: side === "keeper" ? pair.keeperRevision : pair.donorRevision };
  }

  async function loadPair() {
    const mine = ++generation;
    pair = null;
    pairFailed = false;
    const expected = request;
    const key = pairKey;
    if (!expected || key === null || !visible(key)) return;
    try {
      const [keeper, donor, differences] = await Promise.all([
        api.entryGet(expected.keeperId, versionFor(expected, "keeper")),
        api.entryGet(expected.donorId, versionFor(expected, "donor")),
        api.entryDuplicateDifferences(expected),
      ]);
      if (mine === generation && visible(key)) pair = { key, keeper, donor, differences };
    } catch {
      // Usually the pair just changed and the list is reloading; if not, there is a Retry.
      if (mine === generation && visible(key)) pairFailed = true;
    }
  }
  $effect(() => {
    void pairKey;
    void duplicates.refreshing;
    untrack(() => void loadPair());
    return () => void generation++;
  });

  let reviewWasOpen = false;
  $effect(() => {
    const open = duplicates.review !== null;
    if (reviewWasOpen && !open) {
      void tick().then(() => {
        if (document.activeElement === document.body) heading?.focus();
      });
    }
    reviewWasOpen = open;
  });

  const sameList = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

  const rows = $derived.by((): Row[] => {
    if (!current) return [];
    const { keeper, donor, differences } = current;
    const out: Row[] = [];
    /** A row that neither login fills says nothing. */
    const add = (key: string, label: string, differs: boolean, cell: (d: EntryDetailDto_Serialize) => Cell) => {
      const row = { key, label, differs, keeper: cell(keeper), donor: cell(donor) };
      if (row.keeper || row.donor || differs) out.push(row);
    };
    const text = (value: string): Cell => (value === "" ? null : { text: value });

    add("username", t("Username"), keeper.username !== donor.username, (d) => text(d.username));
    add("password", t("Password"), differences.password, (d) => (d.hasPassword ? { secret: { kind: "password" } } : null));
    add("websites", t("Websites"), keeper.url !== donor.url || !sameList(keeper.urls, donor.urls), (d) => text(d.urls.join("\n")));
    add("totp", t("Verification Code"), differences.totp, (d) => (d.totpPeriod === null ? null : { text: t("Set up") }));
    add("passkey", t("Passkey"), differences.passkey, (d) =>
      d.passkey ? { text: d.passkey.usable ? [d.passkey.relyingParty, d.passkey.username].filter(Boolean).join("\n") : t("Damaged passkey") } : null,
    );
    add("sign-in", t("Sign-in method"), keeper.signIn?.provider !== donor.signIn?.provider, (d) =>
      d.signIn ? { text: signInMethodName(d.signIn.provider) } : null,
    );
    add("notes", t("Notes"), differences.notes, (d) => (d.hasNotes ? { secret: { kind: "notesBody" }, plain: true } : null));
    // Field names are the user's own text.
    for (const key of new Set([...keeper.customFields, ...donor.customFields].map((f) => f.key))) {
      add(`custom:${key}`, key, differences.customFields.includes(key), (d) => {
        const field = d.customFields.find((f) => f.key === key);
        if (!field) return null;
        return field.protected ? { secret: { kind: "custom", key } } : text(field.value ?? "");
      });
    }
    add("files", t("Attachments"), differences.attachments, (d) => text(d.attachments.map((a) => a.name).join("\n")));
    add("group", t("Group"), keeper.groupId !== donor.groupId, (d) => text(d.groupName));
    return out;
  });
  const differing = $derived(rows.filter((row) => row.differs).length);

  async function show(index: number) {
    duplicates.show(index);
    await tick();
    // An arrow that just reached the end is disabled and drops the focus, at once or later.
    const active = document.activeElement;
    if (active === document.body || (active instanceof HTMLButtonElement && active.disabled)) heading?.focus();
  }

  const date = (member: DuplicateMemberDto) => (member.modified === null ? t("Unknown date") : formatDate(member.modified, "datetime"));
</script>

{#snippet cell(row: Row, side: Side)}
  {@const value = row[side]}
  <div class="cell" class:empty={value === null} data-side={side}>
    <span class="sr-only">{side === "keeper" ? t("Keep entry") : t("Move entry to Deleted")}</span>
    <span class="sign" class:delete={side === "donor"}><Icon name={side === "keeper" ? "check" : "trash"} size={14} /></span>
    <span class="content">
      {#if value === null}
        <span aria-hidden="true">{"\u2014"}</span><span class="sr-only">{t("None")}</span>
      {:else if "text" in value}
        <span class="text">{value.text}</span>
      {:else if members && request && pairKey !== null}
        {@const key = pairKey}
        {#key pairKey}
          <CompareSecret entryId={members[side].id} field={value.secret} version={versionFor(request, side)}
            current={() => visible(key)} plain={value.plain} name={`${row.label}, ${titles[side]}`} />
        {/key}
      {/if}
    </span>
  </div>
{/snippet}

<PaneHeader>
  <Button variant="plain" onclick={onback}><Icon name="chevron-left" size={14} />{t("Overview")}</Button>
</PaneHeader>
<section class="duplicates" aria-labelledby={headingId}>
  <header>
    <div class="titles">
      <h2 id={headingId} tabindex="-1" bind:this={heading}>{t("Possible duplicates")}</h2>
      {#if group}<p class="domain">{group.domain}</p>{/if}
    </div>
    {#if groups !== null && groups.length > 1}
      <div class="pager">
        <span aria-live="polite">{t("{0} of {1}", [duplicates.index + 1, groups.length])}</span>
        <IconButton icon="chevron-left" label={t("Previous pair")} disabled={duplicates.index === 0} onclick={() => void show(duplicates.index - 1)} />
        <IconButton icon="chevron" label={t("Next pair")} disabled={duplicates.index >= groups.length - 1} onclick={() => void show(duplicates.index + 1)} />
      </div>
    {/if}
  </header>

  {#if duplicates.mergeFailed}
    <Banner role="alert">{t("Could not merge entries. Refresh the list and check the vault’s Deleted and history settings.")}</Banner>
  {/if}
  {#if duplicates.loadFailed}
    {#if !duplicates.mergeFailed}<Banner role="alert">{t("Something went wrong")}</Banner>{/if}
    <div><Button disabled={duplicates.refreshing} onclick={() => void duplicates.refresh()}>{t("Retry")}</Button></div>
  {:else if groups !== null && !group}
    <div class="none" role="status"><EmptyState icon="duplicate" text={t("No possible duplicates found")} /></div>
  {:else if group && members}
    <div class="card" data-testid="comparison">
      <div class="heads">
        {#each SIDES as side (side)}
          <div class="head" data-side={side}>
            <span class="role" class:delete={side === "donor"}>
              <Icon name={side === "keeper" ? "check" : "trash"} size={14} />{side === "keeper" ? t("Keep entry") : t("Move entry to Deleted")}
            </span>
            <div class="who">
              <Avatar text={members[side].title} size={32} />
              <div class="pick">
                {#if side === "keeper"}
                  <Select label={t("Keep entry")} value={group.keeperId} {options} onchange={(id) => duplicates.chooseKeeper(group, id)} />
                {:else}
                  <Select
                    label={t("Move entry to Deleted")}
                    value={group.donorId}
                    options={options.filter((option) => option.value !== group.keeperId)}
                    onchange={(id) => duplicates.chooseDonor(group, id)}
                  />
                {/if}
                <span class="modified">{t("Modified %@", [date(members[side])])}</span>
              </div>
            </div>
          </div>
        {/each}
      </div>
      {#if current}
        <p class="summary" data-testid="difference-count">
          {differing === 0 ? t("No differences in the fields shown.") : t("%lld fields differ", differing)}
        </p>
        {#each rows as row (row.key)}
          <div class="row" class:differs={row.differs} role="group" aria-label={row.label} data-field={row.key}>
            <div class="label">
              <span class="name">{row.label}</span>
              {#if row.differs}<span class="mark"><Icon name="warning" size={12} />{t("Different")}</span>{/if}
            </div>
            {#if row.keeper || row.donor}
              <div class="cells">{@render cell(row, "keeper")}{@render cell(row, "donor")}</div>
            {/if}
          </div>
        {/each}
      {:else if pairFailed}
        <div class="failed">
          <span role="status">{t("Could not load the comparison.")}</span>
          <Button size="small" onclick={() => void duplicates.refresh()}>{t("Retry")}</Button>
        </div>
      {/if}
    </div>
    <div class="finish">
      <p>{t("The kept entry keeps its active sign-in values. Conflicts go into custom fields, and notes, websites and attachments are combined where possible.")}</p>
      <Button disabled={editorOpen || duplicates.merging || !current} onclick={() => {
        if (current && request) duplicates.openReview(request, titles);
      }}
        >{t("Merge duplicate logins")}</Button
      >
    </div>
  {/if}
</section>

{#if duplicates.review && !editorOpen}
  {@const review = duplicates.review}
  <Modal open={true} title={t("Merge duplicate logins")} onclose={() => duplicates.cancelReview()}>
    <p class="confirm">{t("Keep “{0}” and move “{1}” to Deleted?", [review.keeperTitle, review.donorTitle])}</p>
    <p>{t("The other entry’s history and any imported data that could not be combined are recoverable from Deleted. The kept entry’s current version is saved in History. Older versions can be trimmed by your vault’s history settings.")}</p>
    {#snippet footer()}
      <Button disabled={duplicates.merging} onclick={() => duplicates.cancelReview()}>{t("Cancel")}</Button>
      <Button
        disabled={duplicates.merging || duplicates.loadFailed || !current}
        variant="danger"
        onclick={() => void duplicates.confirmMerge(() => heading?.focus())}>{t("Merge")}</Button
      >
    {/snippet}
  </Modal>
{/if}

<style>
  .duplicates {
    /* The columns follow the pane, not the window: the pane can be 360 px in a wide window. */
    container-type: inline-size;
    flex: 1;
    width: 100%;
    max-width: calc(720px + 2 * var(--space-8));
    margin: 0 auto;
    padding: var(--space-2) var(--space-8) var(--space-8);
  }
  header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-5);
    margin-bottom: var(--space-6);
  }
  .titles {
    min-width: 0;
  }
  h2 {
    margin: 0;
    font-size: var(--font-size-title);
    font-weight: 650;
    line-height: 1.25;
  }
  .domain {
    margin: var(--space-1) 0 0;
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .pager {
    display: flex;
    flex: none;
    align-items: center;
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }
  .pager span {
    margin-right: var(--space-2);
  }
  .card {
    overflow: hidden;
    border-radius: var(--radius-card);
    background: var(--card);
    box-shadow: 0 0 0 1px var(--separator);
  }
  .heads,
  .cells {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .head {
    min-width: 0;
    padding: var(--space-5) 14px;
  }
  .role {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-bottom: var(--space-4);
    color: var(--accent);
    font-size: var(--font-size-sm);
    font-weight: 600;
  }
  .role.delete {
    color: var(--danger);
  }
  .who {
    display: flex;
    gap: 10px;
    min-width: 0;
  }
  .pick {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }
  .pick :global(.select) {
    display: flex;
  }
  .modified {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .summary {
    margin: 0;
    padding: var(--space-4) 14px;
    border-top: var(--sep);
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .row {
    padding: 9px 0 10px;
    border-top: var(--sep);
  }
  .row.differs {
    background: var(--warning-bg);
  }
  .label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0 var(--space-4);
    padding: 0 14px var(--space-1);
    color: var(--text-2);
    font-size: var(--font-size-xs);
  }
  .differs .label {
    color: var(--text);
  }
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .mark {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: var(--warning);
    font-weight: 600;
  }
  .cell {
    position: relative;
    display: flex;
    gap: var(--space-4);
    min-width: 0;
    padding: 0 14px;
  }
  .content {
    display: flex;
    flex: 1;
    align-items: flex-start;
    gap: var(--space-2);
    min-width: 0;
    min-height: 28px;
    line-height: 20px;
    font-size: var(--font-size-value);
  }
  /* The first line of a value sits level with the 28 px reveal button beside it. */
  .content > :global(span) {
    padding-top: var(--space-2);
  }
  .text {
    min-width: 0;
    overflow-wrap: anywhere;
    white-space: pre-line;
    user-select: text;
    -webkit-user-select: text;
  }
  .empty .content,
  .failed {
    color: var(--text-2);
  }
  /* Two columns say whose value it is by position. Stacked, the sign of the column head does. */
  .sign {
    display: none;
    flex: none;
    padding-top: 7px;
    color: var(--accent);
  }
  .sign.delete {
    color: var(--danger);
  }
  .cell + .cell,
  .head + .head {
    border-left: var(--sep);
  }
  .failed {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    padding: var(--space-5) 14px;
    border-top: var(--sep);
  }
  .finish {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-6);
    margin-top: var(--space-6);
  }
  .finish p {
    margin: 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .finish :global(.btn) {
    flex: none;
  }
  .none {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 15vh 0 0;
    text-align: center;
  }
  .confirm {
    margin: 0;
    overflow-wrap: anywhere;
  }
  @container (max-width: 459px) {
    .heads,
    .cells {
      grid-template-columns: minmax(0, 1fr);
    }
    .cell + .cell {
      border-left: 0;
    }
    .head + .head {
      border-top: var(--sep);
      border-left: 0;
    }
    .sign {
      display: flex;
    }
    .finish {
      flex-direction: column;
      align-items: flex-start;
      gap: var(--space-5);
    }
  }
</style>
