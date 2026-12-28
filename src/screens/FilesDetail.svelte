<script lang="ts">
  // The attachments of an entry. Export is one backend call: the save dialog opens in Rust, the
  // webview passes only the entry id and the attachment name (R7); `false` is a cancelled dialog.
  import { api } from "../lib/api";
  import type { AttachmentMeta } from "../lib/bindings";
  import { formatBytes } from "../lib/i18n/format";
  import { t } from "../lib/i18n/index.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import Icon from "../lib/ui/Icon.svelte";

  let { entryId, attachments }: { entryId: string; attachments: AttachmentMeta[] } = $props();

  // `true` is a saved file (a short confirmation), `false` a cancelled dialog (silent).
  const exportFile = (name: string) =>
    toasts.guard(async () => {
      if (await api.attachmentExport(entryId, name)) toasts.push("success", t("Exported."));
    });
</script>

<Card heading={t("Attachments")}>
  <ul>
    {#each attachments as file (file.name)}
      <li>
        <Icon name="paperclip" />
        <span class="name">{file.name}</span>
        {#if file.size !== null}<span class="size">{formatBytes(file.size)}</span>{/if}
        <Button variant="plain" size="small" onclick={() => exportFile(file.name)}>{t("Export…")}</Button>
      </li>
    {/each}
  </ul>
</Card>

<style>
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: center;
    gap: 9px;
    min-height: 44px;
    padding: 6px 8px 6px 14px;
    color: var(--text-2);
  }
  li + li {
    background: linear-gradient(var(--separator), var(--separator)) 14px 0 / 100% 1px no-repeat;
  }
  .name {
    flex: 1;
    min-width: 0;
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .size {
    font-size: var(--font-size-sm);
    font-variant-numeric: tabular-nums;
  }
</style>
