<script lang="ts">
  import { onMount, tick } from "svelte";
  import { api } from "../lib/api";
  import { events, type DuplicateGroupDto, type DuplicateMemberDto, type EntryMergeRequest } from "../lib/bindings";
  import { t } from "../lib/i18n/index.svelte";
  import { lockGuard } from "../lib/lock-guard";
  import { navigation } from "../lib/stores/navigation.svelte";
  import { session } from "../lib/stores/session.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Modal from "../lib/ui/Modal.svelte";
  import Select from "../lib/ui/Select.svelte";

  type Group = DuplicateGroupDto & { key: string; keeperId: string; donorId: string };
  type Review = { request: EntryMergeRequest; keeperTitle: string; donorTitle: string };

  const uid = $props.id();
  const headingId = `possible-duplicates-${uid}`;
  const vaultPath = session.status.vaultPath;
  const sameUnlock = lockGuard();
  const editorOpen = $derived(navigation.editModel !== null);

  let mounted = false;
  let generation = 0;
  let sessionRef = "";
  let heading: HTMLElement | undefined = $state();
  let groups = $state<Group[] | null>(null);
  let review = $state<Review | null>(null);
  let merging = $state(false);
  let loadFailed = $state(false);
  let mergeFailed = $state(false);

  // Check the stores as well as mount lifetime: the scope or session can change before
  // Svelte has removed the old section and its confirmation.
  function current(): boolean {
    const scope = navigation.scope;
    return mounted && sameUnlock() && session.status.state === "unlocked"
      && session.status.vaultPath === vaultPath && scope.kind === "category" && scope.category === "security";
  }

  function chooseKeeper(group: Group, id: string) {
    group.keeperId = id;
    if (group.donorId === id) group.donorId = group.members.find((member) => member.id !== id)!.id;
  }

  function memberLabel(group: Group, member: DuplicateMemberDto): string {
    // Different records can have the same title. The ID distinguishes those copies
    // in both the chooser and the confirmation.
    return group.members.some((other) => other.id !== member.id && other.title === member.title)
      ? `${member.title} · ${member.id}`
      : member.title;
  }

  async function refresh() {
    if (!current()) return;
    const request = ++generation;
    try {
      const next = await api.entryDuplicates();
      if (!current() || request !== generation) return;

      const previous = new Map(groups?.map((group) => [group.key, group]));
      groups = next.groups.flatMap((group) => {
        const [first, second] = group.members;
        if (!first || !second) return [];
        // Each member belongs to at most one account bucket per domain.
        const key = `${group.domain}:${first.id}`;
        const old = previous.get(key);
        const keeper = group.members.find((member) => member.id === old?.keeperId) ?? first;
        const donor = group.members.find((member) => member.id === old?.donorId && member.id !== keeper.id)
          ?? (keeper.id === first.id ? second : first);
        return [{ ...group, key, keeperId: keeper.id, donorId: donor.id }];
      });
      sessionRef = next.sessionRef;
      loadFailed = false;
    } catch {
      if (!current() || request !== generation) return;
      groups = null;
      loadFailed = true;
    }
  }

  onMount(() => {
    mounted = true;
    let off: (() => void) | undefined;
    // Tauri's unlisten returns a promise at runtime. Teardown can race the event command.
    const stopListening = () => void Promise.resolve(off?.()).catch(() => {});
    void events.vaultChanged.listen(() => void refresh()).then(
      (unlisten) => {
        off = unlisten;
        if (mounted) void refresh();
        else stopListening();
      },
      () => void refresh(),
    );
    return () => {
      mounted = false;
      stopListening();
    };
  });

  $effect(() => {
    if (editorOpen) review = null;
  });

  function openReview(group: Group) {
    if (!current() || editorOpen || merging || review) return;
    const keeper = group.members.find((member) => member.id === group.keeperId);
    const donor = group.members.find((member) => member.id === group.donorId);
    if (!keeper || !donor || keeper.id === donor.id) return;

    mergeFailed = false;
    review = {
      keeperTitle: memberLabel(group, keeper),
      donorTitle: memberLabel(group, donor),
      request: {
        sessionRef,
        keeperId: keeper.id,
        keeperRevision: keeper.revision,
        donorId: donor.id,
        donorRevision: donor.revision,
      },
    };
  }

  function cancelReview() {
    if (!merging) review = null;
  }

  async function confirmMerge() {
    if (!review || merging || editorOpen || !current()) return;
    merging = true;
    try {
      await api.entryMerge(review.request);
    } catch {
      if (current()) mergeFailed = true;
    }

    if (!current()) return;
    const reloading = refresh();
    review = null;
    // The opener is disabled while the list reloads and may disappear with the donor's group.
    await tick();
    if (current() && !editorOpen && document.activeElement === document.body) heading?.focus();
    await reloading;
    if (current()) merging = false;
  }
</script>

<section class="duplicates" aria-labelledby={headingId}>
  <h2 id={headingId} tabindex="-1" bind:this={heading}>{t("Possible duplicates")}</h2>
  {#if mergeFailed}
    <p class="error" role="alert">{t("Could not merge entries. Refresh the list and check the vault’s Deleted and history settings.")}</p>
  {/if}
  {#if loadFailed}
    {#if !mergeFailed}<p class="error" role="alert">{t("Something went wrong")}</p>{/if}
    <Button onclick={() => void refresh()}>{t("Retry")}</Button>
  {:else if groups !== null && groups.length === 0}
    <p class="empty" role="status">{t("No possible duplicates found")}</p>
  {:else if groups !== null}
    {#each groups as group (group.key)}
      <fieldset>
        <legend>{group.domain}</legend>
        <label>
          {t("Keep entry")}
          <Select
            label={t("Keep entry")}
            value={group.keeperId}
            options={group.members.map((member) => ({ value: member.id, label: memberLabel(group, member) }))}
            onchange={(id) => chooseKeeper(group, id)}
          />
        </label>
        <label>
          {t("Move entry to Deleted")}
          <Select
            label={t("Move entry to Deleted")}
            value={group.donorId}
            options={group.members.filter((member) => member.id !== group.keeperId)
              .map((member) => ({ value: member.id, label: memberLabel(group, member) }))}
            onchange={(id) => (group.donorId = id)}
          />
        </label>
        <Button disabled={editorOpen || merging} onclick={() => openReview(group)}>{t("Merge duplicate logins")}</Button>
      </fieldset>
    {/each}
  {/if}
</section>

{#if review && !editorOpen}
  <Modal open={true} title={t("Merge duplicate logins")} onclose={cancelReview}>
    <p class="confirm">{t("Keep “{0}” and move “{1}” to Deleted?", [review.keeperTitle, review.donorTitle])}</p>
    {#snippet footer()}
      <Button disabled={merging} onclick={cancelReview}>{t("Cancel")}</Button>
      <Button disabled={merging} variant="danger" onclick={() => void confirmMerge()}>{t("Merge")}</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .duplicates {
    flex: 0 1 auto;
    max-height: 50%;
    min-height: 0;
    overflow-y: auto;
    padding: var(--space-6);
    border-bottom: var(--sep);
  }
  h2 {
    margin: 0;
    font-size: var(--font-size-md);
    font-weight: 600;
  }
  fieldset {
    display: grid;
    justify-items: start;
    gap: var(--space-4);
    min-width: 0;
    margin: var(--space-5) 0 0;
    padding: var(--space-4);
    border: var(--sep);
    border-radius: var(--radius);
  }
  legend {
    max-width: 100%;
    padding: 0 var(--space-2);
    overflow-wrap: anywhere;
    font-weight: 500;
  }
  label {
    display: grid;
    gap: var(--space-1);
    width: 100%;
    min-width: 0;
    font-size: var(--font-size-sm);
  }
  label :global(select) {
    min-width: 0;
    width: 100%;
  }
  .empty,
  .error {
    margin: var(--space-3) 0 0;
    font-size: var(--font-size-sm);
  }
  .empty {
    color: var(--text-2);
  }
  .error {
    color: var(--danger);
  }
  .confirm {
    margin: 0;
    overflow-wrap: anywhere;
  }
</style>
