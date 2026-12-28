<script lang="ts">
  // Edits the websites and the match mode of an entry's edit model, in a modal sheet. It works on
  // the model the owner passes (the store-held `navigation.editModel`) and touches nothing else:
  // Save writes the cleaned URL list and the mode into the model and calls `onsave`, Cancel
  // calls `oncancel`; the owner persists or drops the model. The detail pane opens it; the entry
  // editor holds the same rows inline.
  import { untrack } from "svelte";
  import type { EntryEditModel_Serialize } from "../../lib/bindings";
  import { t } from "../../lib/i18n/index.svelte";
  import Button from "../../lib/ui/Button.svelte";
  import Modal from "../../lib/ui/Modal.svelte";
  import WebsiteFields from "./WebsiteFields.svelte";

  let {
    model,
    onsave,
    oncancel,
  }: { model: EntryEditModel_Serialize; onsave: () => void | Promise<void>; oncancel: () => void } = $props();

  // Rows are the sheet's own copy until Save, so Cancel needs no undo.
  let rows = $state(untrack(() => (model.urls.length > 0 ? [...model.urls] : [""])));
  let mode = $state(untrack(() => model.uriMatchMode));
  let saving = $state(false);

  async function save() {
    if (saving) return;
    saving = true;
    model.urls = rows.map((u) => u.trim()).filter((u) => u !== "");
    model.uriMatchMode = mode;
    try {
      await onsave();
    } finally {
      saving = false;
    }
  }
</script>

<Modal open={true} title={t("Websites")} onclose={oncancel} width={460}>
  <WebsiteFields bind:urls={rows} bind:mode />
  {#snippet footer()}
    <Button onclick={oncancel}>{t("Cancel")}</Button>
    <Button variant="primary" disabled={saving} onclick={save}>{t("Save")}</Button>
  {/snippet}
</Modal>
