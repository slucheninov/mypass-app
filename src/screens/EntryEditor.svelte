<script lang="ts">
  // The editor of one entry. The owner (MainApp) mounts one instance per `navigation.editModel`
  // and binds it, so this component edits the store-held model in place; the model carries the
  // password and is nulled by `navigation.closeEditor` on save, cancel and (through the store) lock
  // and vault switch. Dirtiness is a comparison with a snapshot taken when the editor opened; the
  // snapshot is dropped with the component. Errors follow R15: `invalidInput` is one inline
  // message, `limitExceeded` goes to the Files form, everything else is a toast.
  //
  // The editor of an existing entry follows the vault underneath it (Empty Deleted, deleting a
  // parent group, a sync). One rule: unsaved edits are never discarded by a change in the vault,
  // and nothing is written into a place the user did not choose.
  //   1. The entry is gone (`entryGet` answers `notFound`, e.g. Empty Deleted purged it). A clean
  //      editor closes at once with a notice. A dirty one stays open with its draft and says so:
  //      Save then creates a new item from the draft (the purged one cannot be saved into), and
  //      Cancel asks before discarding, like any dirty editor.
  //   2. The entry is in the recycle bin (deleted alone or with its group): the editor stays open
  //      and Save becomes "Restore and save", the user's explicit choice to bring the entry back to
  //      the group shown (also the original group, also the root of a vault with no other group).
  //      The backend refuses a save of a deleted entry without that choice, and checks it inside
  //      the saving transaction, so a delete that lands after the last look cannot be undone silently.
  //   3. The group chosen in the editor was deleted or purged: Save is refused (nothing is sent)
  //      until the user picks a live group. The backend refuses a save into a removed group too.
  import { events } from "../lib/bindings";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { api, ApiFailure, errorMessage } from "../lib/api";
  import type { AddressDto, EntryEditModel_Serialize, EntryTypeDto, PersonDto } from "../lib/bindings";
  import { findGroup, isLiveGroup } from "../lib/group-tree";
  import { t } from "../lib/i18n/index.svelte";
  import { lockGuard } from "../lib/lock-guard";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import { session } from "../lib/stores/session.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import { quietly } from "../lib/unlisten";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import FieldRow from "../lib/ui/FieldRow.svelte";
  import Modal from "../lib/ui/Modal.svelte";
  import PaneHeader from "../lib/ui/PaneHeader.svelte";
  import TextField from "../lib/ui/TextField.svelte";
  import Toggle from "../lib/ui/Toggle.svelte";
  import AddressForm from "./editors/AddressForm.svelte";
  import CardForm from "./editors/CardForm.svelte";
  import FilesForm from "./editors/FilesForm.svelte";
  import Generator from "./Generator.svelte";
  import LoginForm from "./editors/LoginForm.svelte";
  import NotesForm from "./editors/NotesForm.svelte";
  import PersonForm from "./editors/PersonForm.svelte";
  import GroupPicker from "./GroupPicker.svelte";

  let { model = $bindable() }: { model: EntryEditModel_Serialize } = $props();

  const blankAddress = (): AddressDto => ({
    label: "Home",
    fullName: "",
    givenName: "",
    familyName: "",
    organization: "",
    addressLine1: "",
    addressLine2: "",
    city: "",
    region: "",
    postalCode: "",
    countryCode: "",
    countryName: "",
    phone: "",
    email: "",
  });

  const blankPerson = (): PersonDto => ({
    label: "",
    givenName: "",
    familyName: "",
    middleName: "",
    email: "",
    birthDate: "",
    addressIds: [],
  });

  // The backend sends the address and card of those types; a model without them still gets a form.
  // This runs before the baseline is taken, so it never counts as a change.
  untrack(() => {
    if (model.entryType === "address" && !model.address) model.address = blankAddress();
    if (model.entryType === "person" && !model.person) model.person = blankPerson();
    if (model.entryType === "card" && !model.card) model.card = { holder: "", number: "", expiry: "", cvv: "" };
  });

  // Dropped with the component (it holds the password like the model does).
  let baseline: string | null = untrack(() => JSON.stringify($state.snapshot(model)));
  const changed = () => baseline !== null && JSON.stringify($state.snapshot(model)) !== baseline;
  // A proposal from the browser counts as unsaved even untouched: it was taken from the backend
  // and cannot be fetched again, so leaving it (another entry, a lock by the user, quit) asks first.
  const isDirty = () => changed() || navigation.editorSource === "browser";

  let saving = $state(false);
  let confirming = $state(false);
  let picking = $state(false);
  let titleError = $state<string | null>(null);
  let formError = $state<string | null>(null);
  let filesError = $state<string | null>(null);
  let birthDateError = $state<string | null>(null);
  let titleInput: HTMLInputElement | undefined = $state();
  let formEl: HTMLFormElement | undefined = $state();
  let notes: { settle(): Promise<void> } | undefined = $state();

  const headings: Record<EntryTypeDto, () => string> = {
    login: () => t("New Login"),
    address: () => t("New Address"),
    person: () => t("New Person"),
    card: () => t("New Card"),
    notes: () => t("New Note"),
    files: () => t("New Files item"),
  };
  const heading = $derived(model.id === null ? headings[model.entryType]() : t("Edit"));

  // Unknown until the sidebar has loaded; then a group that is not live was removed under the editor.
  const groupRemoved = $derived(
    entries.sidebar !== null && !isLiveGroup(entries.sidebar.groups, entries.sidebar.rootGroupId, model.groupId),
  );
  const groupName = $derived(
    model.groupId === entries.sidebar?.rootGroupId
      ? t("Vault")
      : groupRemoved
        ? t("Deleted")
        : (findGroup(entries.sidebar?.groups ?? [], model.groupId)?.name ?? ""),
  );
  /** The entry being edited is in the recycle bin (deleted under the editor). */
  let entryInBin = $state(false);
  /** The entry was purged under a dirty editor: Save creates a new item from the draft. */
  let entryGone = $state(false);
  const blocked = $derived(
    groupRemoved ? t("The group of this item was deleted. Choose another group to save it.") : null,
  );
  const notice = $derived(
    entryGone
      ? t("This item was permanently deleted. Saving creates a new item with your changes; its attachments and passkey are not carried over.")
      : entryInBin
        ? t("This item is in Deleted. Saving restores it to the selected group.")
        : null,
  );

  /** Saving a purged entry's draft creates a new item: nothing of the old one exists any more, so
   *  its attachments and passkey are dropped from the form (queued removals would name files the new
   *  item never had and fail the save). Files picked for adding stay. */
  function forgetPurgedItem() {
    model.attachments = [];
    model.attachmentOps = model.attachmentOps.filter((op) => op.kind === "add");
    model.passkey = null;
    model.removePasskey = false;
    model.passkeyRef = null;
  }

  /** Asks the backend whether the entry is still there and where it is (rule above, both halves). */
  async function follow() {
    const id = model.id;
    if (id === null || saving || entryGone) return;
    const unchanged = lockGuard();
    try {
      const detail = await api.entryGet(id);
      if (!unchanged() || model.id !== id) return;
      entryInBin = detail.inRecycleBin;
    } catch (e) {
      if (!unchanged() || model.id !== id) return;
      if (e instanceof ApiFailure && e.code === "notFound") {
        if (isDirty()) {
          // The draft may be the only copy of what was typed: keep it (rule above, half 1).
          entryGone = true;
          entryInBin = false;
          forgetPurgedItem();
        } else {
          toasts.push("info", t("This item was deleted, so its editor was closed."));
          close();
        }
      }
      // Any other failure keeps the editor as it is: the next change asks again.
    }
  }

  onMount(() => {
    if (model.id === null) titleInput?.focus();
    navigation.editorDirty = isDirty;
    let off: (() => unknown) | null = null;
    let gone = false;
    if (model.id !== null) {
      void events.vaultChanged
        .listen(() => void follow())
        .then((unlisten) => (gone ? quietly(unlisten) : (off = unlisten)));
    }
    return () => {
      gone = true;
      if (off) quietly(off);
    };
  });
  // The backend's quit flow asks before it discards unsaved changes: report every change of the
  // dirty state (the snapshot inside `isDirty` tracks the whole model).
  $effect(() => navigation.reportEditorDirty(isDirty()));
  onDestroy(() => {
    navigation.reportEditorDirty(false);
    baseline = null;
    if (navigation.editorDirty === isDirty) navigation.editorDirty = null;
  });

  // Another editor was requested over this dirty one: ask before it replaces this model.
  $effect(() => {
    if (navigation.pendingModel || navigation.leavePending) confirming = true;
  });

  function keepEditing() {
    confirming = false;
    navigation.pendingModel = null;
    navigation.answerLeave(false);
  }

  function discard() {
    confirming = false;
    const next = navigation.pendingModel;
    if (navigation.leavePending) navigation.answerLeave(true);
    else if (next) navigation.openEditor(next);
    else close();
  }

  /** Moves focus to the inline error so a keyboard user lands on it. */
  async function focusError() {
    await tick();
    formEl?.querySelector<HTMLElement>('[role="alert"]')?.focus();
  }

  function close() {
    navigation.closeEditor();
  }

  function cancel() {
    if (saving) return;
    if (isDirty()) confirming = true;
    else close();
  }

  /** The banner's Dismiss: discards the proposal at once, unless the user edited it meanwhile. */
  function dismiss() {
    if (saving) return;
    if (changed()) confirming = true;
    else close();
  }

  async function save() {
    if (saving) return;
    titleError = formError = filesError = birthDateError = null;
    if (blocked) {
      // The alert is already on screen (it follows `blocked`); Save only moves focus to it.
      void focusError();
      return;
    }
    const payload = $state.snapshot(model);
    payload.title = payload.title.trim();
    payload.urls = payload.urls.map((u) => u.trim()).filter((u) => u !== "");
    payload.customFields = payload.customFields.filter((f) => f.key.trim() !== "" || f.value !== "");
    // A date input gives an ISO date or nothing; the backend checks the calendar date again.
    if (payload.person && payload.person.birthDate !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(payload.person.birthDate)) {
      birthDateError = t("Enter a valid birth date");
      return;
    }
    // Only a login needs a title here: an address takes its label from the backend when it has none.
    if (payload.entryType === "login" && payload.title === "") {
      titleError = t("Enter a title");
      titleInput?.focus();
      return;
    }
    // The explicit choices of the rule above: a deleted entry is restored, a purged one is recreated.
    payload.restore = entryInBin && !entryGone;
    if (entryGone) payload.id = null;
    saving = true;
    let resync = false;
    const unchanged = lockGuard();
    try {
      const id = await api.entrySave(payload);
      if (!unchanged()) return;
      // A draft write still in flight must land before the clear below, never after it.
      await notes?.settle();
      if (!unchanged()) return;
      const previous = model.id;
      navigation.select(id);
      close();
      // The saved note supersedes its drafts (R30); a failure here is invisible and harmless.
      if (previous !== null) void api.draftClear(previous).catch(() => undefined);
    } catch (e) {
      if (!unchanged()) return;
      if (e instanceof ApiFailure && e.code === "limitExceeded") {
        filesError = errorMessage(e);
        void focusError();
      } else if (e instanceof ApiFailure && e.code === "invalidInput") {
        formError = errorMessage(e);
        void focusError();
      } else toasts.reportError(e);
      // The vault changed under the save (a delete, a purge): look again, so the editor shows why.
      resync = e instanceof ApiFailure && (e.code === "notFound" || e.code === "invalidInput");
    } finally {
      saving = false;
    }
    if (resync) void follow();
  }

  // Mod+Enter saves, Escape cancels. A dialog of the editor (websites, group picker, discard) owns
  // its own keys: the event is ignored when it comes from inside one.
  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void save();
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancel();
    }
  }

  // A lock drops the model through the store; nothing here may outlive it.
  const epoch = session.lockEpoch;
  $effect(() => {
    if (session.lockEpoch !== epoch) baseline = null;
  });
</script>

<svelte:window {onkeydown} />

<form bind:this={formEl} class="editor" onsubmit={(e) => e.preventDefault()} aria-labelledby="editor-title">
  <div class="bar">
    <PaneHeader>
      <h2 id="editor-title" data-tauri-drag-region>{heading}</h2>
      <Button disabled={saving} onclick={cancel}>{t("Cancel")}</Button>
      <Button variant="primary" disabled={saving} onclick={() => void save()}>
        {entryInBin && !entryGone ? t("Restore and save") : t("Save")}
      </Button>
    </PaneHeader>
  </div>

  <div class="content">

    {#if navigation.editorSource === "browser"}
      <!-- A save proposal from the browser: nothing is stored until Save; Dismiss is the same as Cancel. -->
      <div class="banner" data-testid="proposal-banner">
        <span>{t("Saving from your browser")}</span>
        <Button variant="plain" disabled={saving} onclick={dismiss}>{t("Dismiss")}</Button>
      </div>
    {/if}

    {#if blocked}<p class="form-error" role="alert" tabindex="-1">{blocked}</p>{/if}
    {#if notice}<p class="notice" role="status" data-testid="editor-notice">{notice}</p>{/if}
    {#if formError}<p class="form-error" role="alert" tabindex="-1">{formError}</p>{/if}

    <div class="body">
      <TextField label={t("Title")} bind:value={model.title} bind:input={titleInput} error={titleError} />

      {#if model.entryType === "login"}
        <LoginForm bind:model>
          {#snippet generatorSlot({ onuse, host, recordUrl })}
            <Generator {host} {recordUrl} {onuse} />
          {/snippet}
        </LoginForm>
      {:else if model.entryType === "address" && model.address}
        <AddressForm bind:address={model.address} />
      {:else if model.entryType === "person" && model.person}
        <PersonForm bind:person={model.person} {birthDateError} />
      {:else if model.entryType === "card" && model.card}
        <CardForm bind:card={model.card} />
      {:else if model.entryType === "notes"}
        <NotesForm bind:this={notes} bind:model />
      {:else if model.entryType === "files"}
        <FilesForm bind:model error={filesError} />
      {/if}

      <Card>
        <FieldRow label={t("Group")} layout="inline">
          <Button variant="plain" onclick={() => (picking = true)}>{groupName}</Button>
        </FieldRow>
        <FieldRow label={t("Favorite")} layout="inline">
          <Toggle checked={model.favorite} label={t("Favorite")} onchange={(v) => (model.favorite = v)} />
        </FieldRow>
      </Card>
    </div>
  </div>
</form>

<GroupPicker
  open={picking}
  title={t("Group")}
  current={model.groupId}
  onpick={(id) => {
    model.groupId = id;
    picking = false;
  }}
  onclose={() => (picking = false)}
/>

{#if confirming}
  <Modal open={true} title={t("Discard changes?")} onclose={keepEditing}>
    <p>{t("Your changes to this item will be lost.")}</p>
    {#snippet footer()}
      <Button onclick={keepEditing}>{t("Keep editing")}</Button>
      <Button variant="danger" onclick={discard}>{t("Discard")}</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .bar {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--canvas);
  }
  h2 {
    flex: 1;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    font-size: var(--font-size-lg);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .content {
    box-sizing: border-box;
    max-width: calc(var(--content-width) + 52px);
    margin: 0 auto;
    padding: 4px 26px 28px;
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin: 0 0 12px;
    padding: 6px 10px;
    border: var(--sep);
    border-radius: var(--radius);
    background: var(--canvas);
    color: var(--text-2);
    font-size: 13px;
  }
  .notice {
    margin: 0 0 12px;
    padding: 8px 10px;
    border: var(--sep);
    border-radius: var(--radius);
    background: var(--canvas);
    color: var(--text-2);
    font-size: 13px;
  }
  .form-error {
    margin: 0 0 12px;
    padding: 8px 10px;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    color: var(--danger);
  }
</style>
