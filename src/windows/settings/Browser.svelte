<script lang="ts">
  // Settings -> Browser: the bridge state, the connected browsers with their last diagnostics
  // report, and the native messaging host of every supported browser. The status comes from the
  // `browser` store (refreshed on mount and on every `BridgeChangedEvent`); it never holds the
  // pairing code, which belongs to the main window's sheet.
  import { onMount } from "svelte";
  import { platform } from "../../lib/platform.svelte";
  import { api } from "../../lib/api";
  import type { BrowserDiagnosticsDto, PairedBrowserDto_Serialize } from "../../lib/bindings";
  import { formatDate } from "../../lib/i18n/format";
  import { t } from "../../lib/i18n/index.svelte";
  import { lockGuard } from "../../lib/lock-guard";
  import { browser } from "../../lib/stores/browser.svelte";
  import { toasts } from "../../lib/stores/toasts.svelte";
  import Banner from "../../lib/ui/Banner.svelte";
  import Button from "../../lib/ui/Button.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import Icon from "../../lib/ui/Icon.svelte";
  import Modal from "../../lib/ui/Modal.svelte";
  import Toggle from "../../lib/ui/Toggle.svelte";
  import { settings } from "../../lib/stores/settings.svelte";
  import { applyPatch } from "./apply";
  import FormError from "./FormError.svelte";
  import Row from "./Row.svelte";
  import BrowserHelpSheet from "./BrowserHelpSheet.svelte";

  let active = false;
  onMount(() => {
    active = true;
    const stop = browser.watchStatus();
    return () => {
      active = false;
      stop();
    };
  });

  function paneGuard(): () => boolean {
    const sameSession = lockGuard();
    return () => active && sameSession();
  }

  let helping = $state(false);
  let revoking = $state<PairedBrowserDto_Serialize | null>(null);
  let removing = $state(false);
  let resetting = $state(false);
  let busy = $state(false);

  const status = $derived(browser.status);

  let settingError = $state<string | null>(null);
  async function setRememberSocialSignIn(rememberSocialSignIn: boolean) {
    settingError = await applyPatch({ rememberSocialSignIn });
  }

  async function setPasskeyProxy(passkeyProxyEnabled: boolean) {
    settingError = await applyPatch({ passkeyProxyEnabled });
  }

  async function setOfferAutofillSignIn(offerAutofillSignIn: boolean) {
    const current = paneGuard();
    settingError = await applyPatch({ offerAutofillSignIn });
    // The failed save can still change the setting in Rust's memory.
    if (settingError && current()) await settings.load().catch(() => {});
  }

  // The machine-readable reason the bridge is down (other than the pairing list), as a message.
  const startFailureLine = $derived.by(() => {
    switch (status?.startFailure) {
      case "endpointStoreUnusable":
        return t("Browser integration is not running because its connection record could not be stored. Check the permissions of the MyPass data folder, then restart MyPass.");
      case "listenerUnavailable":
        return t("Browser integration is not running because the local connection could not be opened. Restart MyPass.");
      case "workerUnavailable":
        return t("Browser integration is not running because a background task could not be started. Restart MyPass.");
      default:
        return null;
    }
  });

  function passkeyLine(d: BrowserDiagnosticsDto): string {
    switch (d.proxyState) {
      case "active":
        return t("MyPass was ready to receive passkey requests at the last check.");
      case "disabled":
        return t("MyPass passkeys were turned off at the last check.");
      case "locked":
        return t("Unlock MyPass, then reopen its browser extension.");
      case "unpaired":
        return t("Connect this browser to MyPass again.");
      case "attachment-error":
        return t("MyPass could not handle passkeys. Disable other passkey extensions, then check again.");
      default:
        return t("Open MyPass and reopen its browser extension to check passkeys.");
    }
  }

  function savingLine(d: BrowserDiagnosticsDto): string {
    if (d.passwordSavingEnabled === true) return t("Browser password saving: on");
    if (d.passwordSavingEnabled === false) return t("Browser password saving: off");
    return t("Browser password saving: unknown");
  }

  function managerLine(d: BrowserDiagnosticsDto): string {
    if (d.permissionState === "not-granted") {
      return t("Check not allowed yet. In the MyPass extension, choose Check this browser and allow the check.");
    }
    if (d.permissionState !== "granted") {
      return t("Browser check permission could not be read. Reopen the extension and try again.");
    }
    if (d.extensionScanState === "not-checked") {
      return t("Extension check has not run. Choose Check this browser in the MyPass extension.");
    }
    if (d.extensionScanState !== "complete") {
      return t("Installed extensions could not be checked. Check them manually in your browser.");
    }
    return d.enabledManagers.length === 0
      ? t("No recognized competing extensions were enabled at the last check.")
      : t("Enabled managers: %@. Disable them in this browser profile.", [d.enabledManagers.join(", ")]);
  }

  /** Whether the last report holds something the reader should act on. */
  function needsAttention(d: BrowserDiagnosticsDto | null): boolean {
    return d !== null && (d.proxyState === "attachment-error" || d.proxyState === "unpaired" || d.enabledManagers.length > 0);
  }

  function registrationLabel(state: string): string {
    switch (state) {
      case "ok":
        return t("OK");
      case "missing":
        return t("Missing");
      case "stale":
        return t("Out of date");
      default:
        return t("Error");
    }
  }

  async function revoke() {
    const target = revoking;
    if (!target || busy) return;
    const current = paneGuard();
    busy = true;
    try {
      await api.browserRevoke(target.id);
      revoking = null;
    } catch {
      if (current()) toasts.push("error", t("Could not revoke this browser. Try again."));
    } finally {
      busy = false;
    }
    if (current()) await browser.refresh();
  }

  async function repair() {
    if (busy) return;
    const current = paneGuard();
    busy = true;
    try {
      const registrations = await api.browserReinstallHost();
      if (current() && browser.status) browser.status = { ...browser.status, registrations };
    } catch (e) {
      if (current()) toasts.reportError(e);
    } finally {
      busy = false;
    }
  }

  async function removeIntegration() {
    if (busy) return;
    const current = paneGuard();
    busy = true;
    try {
      const registrations = await api.browserUnregisterHost();
      if (current() && browser.status) browser.status = { ...browser.status, registrations };
      removing = false;
    } catch (e) {
      if (current()) toasts.reportError(e);
    } finally {
      busy = false;
    }
  }

  async function reset() {
    if (busy) return;
    const current = paneGuard();
    busy = true;
    try {
      await api.browserResetPairings();
      resetting = false;
    } catch (e) {
      if (current()) toasts.reportError(e);
    } finally {
      busy = false;
    }
    if (current()) await browser.refresh();
  }
</script>

<FormError message={settingError} />
{#if browser.failed && !status}
  <Banner role="alert">
    {t("Browser status could not be read.")}
    {#snippet actions()}<Button variant="plain" onclick={() => void browser.refresh()}>{t("Retry")}</Button>{/snippet}
  </Banner>
{/if}

{#if status}
  {#if status.pairingStoreFailed}
    <Banner role="alert">
      {t("The list of connected browsers could not be read, so browser integration is not running.")}
      {#snippet actions()}<Button variant="plain" onclick={() => (resetting = true)}>{t("Reset paired browsers")}</Button>{/snippet}
    </Banner>
  {/if}
  {#if startFailureLine}
    <div data-testid="start-failure" data-reason={status.startFailure}><Banner role="alert"><p>{startFailureLine}</p></Banner></div>
  {/if}
  {#each status.registrations.filter((r) => r.state === "error" || r.state === "stale") as failed (failed.id)}
    <Banner role="alert">{failed.display}: {failed.detail ?? registrationLabel(failed.state)}</Banner>
  {/each}

  <Card
    heading={t("Connected browsers")}
    level={2}
    note={status.paired.length > 0 ? t("This is the last reported state, not a live check. Reopen the extension and choose Check this browser after changing another manager.") : undefined}
  >
    <div class="line state">
      <span class="dot" class:on={status.listening} aria-hidden="true"></span>
      <span class="grow" data-testid="bridge-state">{status.listening ? t("Listening") : t("Not running")}</span>
      <Button variant={status.paired.length === 0 ? "primary" : "secondary"} onclick={() => (helping = true)}>{t("Connect a browser")}</Button>
    </div>
    {#if status.paired.length === 0}
      <p class="line muted">{t("No browsers connected yet")}</p>
    {:else}
      <ul>
        {#each status.paired as paired (paired.id)}
          <li>
            <div class="line">
              <div class="grow">
                <div>{paired.label}</div>
                {#if paired.createdAt !== null}
                  <div class="muted small">{t("Connected %@", [formatDate(paired.createdAt, "datetime")])}</div>
                {/if}
              </div>
              <Button variant="danger-quiet" size="small" aria-label={`${t("Revoke")}: ${paired.label}`} onclick={() => (revoking = paired)}>
                {t("Revoke")}
              </Button>
            </div>
            <!-- Folded unless the last report names something to fix. -->
            <details open={needsAttention(paired.diagnostics)}>
              <summary><Icon name="chevron" size={11} />{t("Last browser check")}</summary>
              {#if paired.diagnostics}
                <ul class="report">
                  <li>{passkeyLine(paired.diagnostics)}</li>
                  <li>{savingLine(paired.diagnostics)}</li>
                  <li>{managerLine(paired.diagnostics)}</li>
                  {#if paired.diagnostics.receivedAt !== null}
                    <li>{t("Last checked")}: {formatDate(paired.diagnostics.receivedAt, "datetime")}</li>
                  {/if}
                </ul>
              {:else}
                <p class="report">{t("No report received in this app session. Open this browser’s MyPass extension and choose Check this browser.")}</p>
              {/if}
            </details>
          </li>
        {/each}
      </ul>
    {/if}
  </Card>
{/if}

{#if settings.value}
  <Card heading={t("On websites")} level={2}>
    <Row label={t("Use MyPass for Chrome passkeys")}>
      <Toggle
        checked={settings.value.passkeyProxyEnabled}
        label={t("Use MyPass for Chrome passkeys")}
        onchange={(v) => void setPasskeyProxy(v)}
      />
      {#snippet hint()}
        {settings.value?.passkeyProxyEnabled
          ? t(
              "Reopen the MyPass browser extension to apply this setting. Then use the website’s sign-in or create-passkey button and approve in the MyPass browser extension. While MyPass handles passkeys, Chrome’s other passkey choices are unavailable.",
            )
          : t("Turn this on to save and use passkeys in MyPass. Reopen the browser extension after changing this setting.")}
      {/snippet}
    </Row>
    <Row label={t("Remember social sign-in")}>
      <Toggle
        checked={settings.value.rememberSocialSignIn}
        label={t("Remember social sign-in")}
        onchange={(v) => void setRememberSocialSignIn(v)}
      />
      {#snippet hint()}
        {t("MyPass can remember sign-ins with Google, Facebook, Apple, Microsoft, GitHub or X.")}
        {t("To save a sign-in method, confirm it on the website or in the extension popup.")}
      {/snippet}
    </Row>
    <Row label={t("Offer to sign in on websites")}>
      <Toggle
        checked={settings.value.offerAutofillSignIn}
        label={t("Offer to sign in on websites")}
        onchange={(v) => void setOfferAutofillSignIn(v)}
      />
      {#snippet hint()}
        {t("Matching HTTPS sites can detect when an offer appears. Selecting an offer fills and submits the sign-in form.")}
      {/snippet}
    </Row>
  </Card>
{/if}

{#if status}
  <details class="diagnostics">
    <summary><Icon name="chevron" size={11} />{t("Diagnostics")}</summary>
    <Card
      heading={t("Native host")}
      level={2}
      note={platform.os === "windows"
        ? t("Chrome and Edge are supported. Chromium is registered when installed. Other Chromium browsers may use these registrations, but support is unverified.")
        : undefined}
    >
      {#snippet actions()}
        {#if status.endpointStore === "developmentFile"}<span class="muted small">{t("Development file store")}</span>{/if}
        {#if status.endpointStore === "dpapi"}<span class="muted small">{t("Windows DPAPI store")}</span>{/if}
      {/snippet}
      {#if status.registrations.length === 0}
        <p class="line muted">{t("No supported browsers found")}</p>
      {:else}
        <ul>
          {#each status.registrations as registration (registration.id)}
            <li class="line registration">
              <span class="grow">{registration.display}</span>
              <span class="chip {registration.state}" data-testid="registration-state">{registrationLabel(registration.state)}</span>
            </li>
          {/each}
        </ul>
      {/if}
      <div class="line buttons">
        <Button onclick={() => void toasts.guard(() => api.browserShowExtensionFolder())}>{t("Show extension folder")}</Button>
        {#if platform.os === "windows"}<Button variant="danger-quiet" disabled={busy} onclick={() => (removing = true)}>{t("Remove browser integration")}</Button>{/if}
        {#if status.canReinstallHost}<Button disabled={busy} onclick={() => void repair()}>{t("Repair")}</Button>{/if}
      </div>
    </Card>
  </details>
{/if}

{#if helping}
  <BrowserHelpSheet onclose={() => (helping = false)} />
{/if}

{#if removing}
  <Modal open={true} title={t("Remove browser integration?")} onclose={() => (removing = false)}>
    <p>{t("MyPass will register browser integration again on the next launch. Repair restores it now. To uninstall, remove integration, then quit MyPass and delete the extracted app.")}</p>
    {#snippet footer()}
      <Button onclick={() => (removing = false)}>{t("Cancel")}</Button>
      <Button variant="danger" disabled={busy} onclick={() => void removeIntegration()}>{t("Remove")}</Button>
    {/snippet}
  </Modal>
{/if}

{#if revoking}
  <Modal open={true} title={t("Revoke this browser?")} onclose={() => (revoking = null)}>
    <p>{t("The browser will need to be connected again.")}</p>
    {#snippet footer()}
      <Button onclick={() => (revoking = null)}>{t("Cancel")}</Button>
      <Button variant="danger" disabled={busy} onclick={() => void revoke()}>{t("Revoke")}</Button>
    {/snippet}
  </Modal>
{/if}

{#if resetting}
  <Modal open={true} title={t("Reset paired browsers?")} onclose={() => (resetting = false)}>
    <p>{t("Every browser will need to be connected again.")}</p>
    {#snippet footer()}
      <Button onclick={() => (resetting = false)}>{t("Cancel")}</Button>
      <Button variant="danger" disabled={busy} onclick={() => void reset()}>{t("Reset")}</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  p {
    margin: 0;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    box-sizing: border-box;
    min-height: 44px;
    padding: 7px 14px;
  }
  .state {
    gap: var(--space-4);
  }
  .grow {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--control-border);
  }
  .dot.on {
    background: var(--accent);
  }
  .muted {
    color: var(--text-2);
  }
  .small {
    font-size: var(--font-size-sm);
  }
  .registration {
    min-height: 36px;
  }
  .chip {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .chip.stale,
  .chip.error {
    color: var(--danger);
  }
  .buttons {
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-4);
  }
  details:not(.diagnostics) {
    padding: 0 14px 9px;
  }
  summary {
    display: inline-flex;
    align-items: center;
    gap: var(--space-3);
    border-radius: 4px;
    color: var(--text-2);
    font-size: var(--font-size-sm);
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary:hover {
    color: var(--text);
  }
  summary :global(svg) {
    transition: transform var(--motion-fast);
  }
  details[open] > summary :global(svg) {
    transform: rotate(90deg);
  }
  .diagnostics > summary {
    margin: 0 14px var(--space-4);
    font-weight: 600;
  }
  .report {
    display: grid;
    gap: var(--space-2);
    margin-top: var(--space-2);
    padding-left: 17px;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
</style>
