<script lang="ts">
  // The current vault (status only: the toolbar owns opening another one) and its backups: how many
  // to keep, how often, the list with Restore (confirmed first) and a button that reveals the folder.
  // The reveal label is the one place the UI names the file manager.
  import LocationChangeSheet from "../../screens/LocationChangeSheet.svelte";
  import DisplacedCopiesSection from "../../screens/DisplacedCopiesSection.svelte";
  import SecondaryFolderSection from "../../screens/SecondaryFolderSection.svelte";
  import StorageBanner from "../../screens/StorageBanner.svelte";
  import { sync } from "../../lib/stores/sync.svelte";
  import type { FolderProbe_Serialize } from "../../lib/bindings";
  import { onMount } from "svelte";
  import { api, ApiFailure, errorMessage } from "../../lib/api";
  import type { BackupInterval, BackupStatus_Serialize } from "../../lib/bindings";
  import { formatBytes, formatDate } from "../../lib/i18n/format";
  import { t } from "../../lib/i18n/index.svelte";
  import { platform } from "../../lib/platform.svelte";
  import { session } from "../../lib/stores/session.svelte";
  import { settings } from "../../lib/stores/settings.svelte";
  import { connectedInfo, statusKind, statusLabel } from "../../screens/vault-status";
  import Banner from "../../lib/ui/Banner.svelte";
  import Button from "../../lib/ui/Button.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import Icon from "../../lib/ui/Icon.svelte";
  import Modal from "../../lib/ui/Modal.svelte";
  import Select from "../../lib/ui/Select.svelte";
  import Stepper from "../../lib/ui/Stepper.svelte";
  import { applyPatch } from "./apply";
  import { DebouncedNumber } from "./debounced.svelte";
  import FormError from "./FormError.svelte";
  import Row from "./Row.svelte";

  let target = $state<FolderProbe_Serialize | null>(null);
  let choosing = $state(false);
  let requestedIcloud = $state(false);
  async function choose(icloud: boolean) {
    if (choosing || session.status.state !== "unlocked") return;
    choosing = true; requestedIcloud = icloud;
    const epoch = session.lockEpoch;
    try {
      const token = await api.vaultLocationPick();
      if (token) {
        const result = await api.vaultLocationProbe(token);
        if (epoch === session.lockEpoch && session.status.state === "unlocked") target = result;
      }
    } catch (e) { error = errorMessage(e); } finally { choosing = false; }
  }
  const COUNT_MIN = 1;
  const COUNT_MAX = 50;

  let error = $state<string | null>(null);
  let resets = $state(0);
  let backups = $state<BackupStatus_Serialize | null>(null);
  let restoring = $state<string | null>(null);
  let busy = false;

  const kind = $derived(statusKind(session.status.fileStatus));
  const info = $derived(connectedInfo(session.status.fileStatus));

  const intervals = $derived<{ value: BackupInterval; label: string }[]>([
    { value: "everySave", label: t("Every save") },
    { value: "tenMinutes", label: t("Every 10 minutes") },
    { value: "hourly", label: t("Hourly") },
    { value: "daily", label: t("Daily") },
  ]);

  const revealLabel = $derived(platform.os === "windows" ? t("Show in Explorer") : t("Show in Finder"));

  async function loadBackups() {
    try {
      backups = await api.backupList();
    } catch (e) {
      backups = null;
      // No vault or a locked one simply has no list to show.
      if (!(e instanceof ApiFailure && (e.code === "noVault" || e.code === "locked"))) error = errorMessage(e);
    }
  }

  async function send(patch: Parameters<typeof applyPatch>[0]) {
    error = await applyPatch(patch);
    if (error) resets += 1;
    else await loadBackups();
  }

  const count = new DebouncedNumber(
    () => settings.value?.backupCount ?? 10,
    async (backupCount) => void (await send({ backupCount })),
  );

  async function reveal() {
    try {
      await api.appRevealBackups();
    } catch (e) {
      error = errorMessage(e);
    }
  }

  async function restore() {
    const id = restoring;
    if (id === null || busy) return;
    busy = true;
    try {
      await api.backupRestore(id);
      error = null;
    } catch (e) {
      // A backup made under another master password cannot be opened: the backend says `invalidInput`.
      error =
        e instanceof ApiFailure && e.code === "invalidInput"
          ? t("The backup does not open with your current master password")
          : errorMessage(e);
    } finally {
      busy = false;
      restoring = null;
    }
    await loadBackups();
  }

  const dash = "—";

  // The list belongs to one unlocked stretch of one vault: unlocking from another window or
  // switching vaults reloads it. A primitive key, so a save-state change does not.
  const vaultKey = $derived(session.status.state === "unlocked" ? (session.status.vaultPath ?? "") : null);
  $effect(() => {
    void vaultKey;
    void loadBackups();
  });

  onMount(() => () => count.flush());
</script>

<FormError message={error} />
<StorageBanner inset />
<Card label={t("Vault")}>
  <div class="vault">
    <span class="tile" aria-hidden="true"><Icon name="vault" size={20} /></span>
    <div class="about">
      <p class="name">{session.status.vaultName ?? dash}</p>
      {#if session.status.vaultPath}<p class="path">{session.status.vaultPath}</p>{/if}
      {#if kind}
        <p class="status" class:problem={kind !== "connected" && kind !== "downloading"}>
          <span>{statusLabel(kind)}</span>
          {#if info && info.size !== null}<span>{formatBytes(info.size)}</span>{/if}
          {#if info && info.modified}<span>{formatDate(info.modified, "datetime")}</span>{/if}
        </p>
      {/if}
    </div>
  </div>
  <div class="place">
    <span class="where">{sync.storage.location === "iCloudDrive" ? t("iCloud Drive") : t("Local file")}</span>
    {#if platform.os === "macos"}<Button size="small" disabled={choosing || session.status.state !== "unlocked"} onclick={() => void choose(true)}>{t("Choose folder in iCloud Drive…")}</Button>{/if}
    <Button size="small" disabled={choosing || session.status.state !== "unlocked"} onclick={() => void choose(false)}>{t("Move to a local folder…")}</Button>
  </div>
</Card>
{#if target}<LocationChangeSheet {target} {requestedIcloud} onclose={() => target = null} />{/if}

<SecondaryFolderSection />
<DisplacedCopiesSection />

{#if settings.value}
  <Card heading={t("Backups")} level={2}>
    {#snippet actions()}<Button variant="plain" size="small" onclick={reveal}><Icon name="folder" size={13} />{revealLabel}</Button>{/snippet}
    <Row label={t("Keep")}>
      <Stepper
        value={count.value}
        min={COUNT_MIN}
        max={COUNT_MAX}
        step={1}
        label={t("Keep")}
        onchange={(v) => {
          error = null;
          count.set(v);
        }}
      />
    </Row>
    <Row label={t("Backup interval")}>
      {#key resets}
        <Select
          value={settings.value.backupInterval}
          options={intervals}
          label={t("Backup interval")}
          onchange={(backupInterval) => send({ backupInterval })}
        />
      {/key}
    </Row>
  </Card>
{/if}

{#if backups?.lastFailure}
  <Banner role="status">
    {t("Last backup failed")}{#if backups.lastFailure.at !== null}{": "}{formatDate(backups.lastFailure.at, "datetime")}{/if}
  </Banner>
{/if}

{#if backups && backups.items.length > 0}
  <Card label={t("Backups")}>
    <ul>
      {#each backups.items as item (item.id)}
        <li>
          <span class="when">{item.created === null ? dash : formatDate(item.created, "datetime")}</span>
          <span class="size">{item.size === null ? dash : formatBytes(item.size)}</span>
          <Button size="small" onclick={() => (restoring = item.id)}>{t("Restore…")}</Button>
        </li>
      {/each}
    </ul>
  </Card>
{/if}

<Modal open={restoring !== null} title={t("Restore this backup?")} onclose={() => (restoring = null)}>
  <p>{t("Restore this backup? Your current vault is backed up first.")}</p>
  {#snippet footer()}
    <Button onclick={() => (restoring = null)}>{t("Cancel")}</Button>
    <Button variant="primary" onclick={restore}>{t("Restore")}</Button>
  {/snippet}
</Modal>

<style>
  .vault {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    padding: var(--space-6) 14px;
  }
  .tile {
    display: grid;
    flex: none;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: 10px;
    background: var(--selected-tint);
    color: var(--accent);
  }
  .about {
    min-width: 0;
  }
  .about p {
    margin: 0;
  }
  .name {
    font-size: var(--font-size-lg);
    font-weight: 600;
  }
  .status span + span::before {
    content: "\00b7";
    margin: 0 6px;
  }
  .path,
  .status {
    color: var(--text-2);
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
  }
  .status.problem {
    color: var(--warning);
  }
  .place {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-4);
    padding: var(--space-4) 14px;
  }
  .where {
    flex: 1 0 auto;
  }
  li {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-height: 38px;
    padding: 0 14px;
  }
  .when {
    flex: 1;
  }
  .size {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
</style>
