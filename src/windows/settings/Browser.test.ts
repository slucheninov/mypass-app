import { act, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import type { BrowserDiagnosticsDto_Serialize, BrowserStatus_Serialize } from "../../lib/bindings";
import { setLanguage } from "../../lib/i18n/index.svelte";
import { browser } from "../../lib/stores/browser.svelte";
import { expectNoAxeViolations } from "../../test/axe";
import { calls } from "../../test/mainApp";
import { renderSettingsApp } from "../../test/settingsApp";
import { sourceFiles } from "../../test/sourceScan";
import { untranslatedFindings } from "../../test/textScan";
import en from "../../lib/i18n/locales/en.json";
import ru from "../../lib/i18n/locales/ru.json";
import uk from "../../lib/i18n/locales/uk.json";
import { apiError, type FakeBackend } from "../../test/fakeBackend";

afterEach(() => setLanguage("en"));

const CONNECTED = Date.UTC(2026, 10, 1, 12, 0);

const diagnostics = (over: Partial<BrowserDiagnosticsDto_Serialize> = {}): BrowserDiagnosticsDto_Serialize => ({
  proxyState: "active",
  permissionState: "granted",
  passwordSavingEnabled: false,
  extensionScanState: "complete",
  enabledManagers: [],
  receivedAt: CONNECTED,
  ...over,
});

const status = (over: Partial<BrowserStatus_Serialize> = {}): BrowserStatus_Serialize => ({
  listening: true,
  pairingStoreFailed: false,
  startFailure: null,
  paired: [{ id: "b1", label: "Chrome (Work)", createdAt: CONNECTED, diagnostics: null }],
  pairing: null,
  registrations: [],
  hostPath: null,
  endpointStore: "developmentFile",
  canReinstallHost: true,
  ...over,
});

const open = (over: Partial<BrowserStatus_Serialize> = {}) =>
  renderSettingsApp({}, { pane: "Browser", prepare: (fake) => void (fake.state.browser = status(over)) });

const panel = () => screen.getByRole("tabpanel");

const SIGN_IN_CONFIRMATION = "To remember a sign-in with a provider such as Google, confirm it on the website or in the extension popup.";

describe("Browser pane", () => {
  it("persists both values of the autofill offer preference", async () => {
    const { fake } = await open();
    const user = userEvent.setup();
    const toggle = await screen.findByRole("switch", { name: "Offer to sign in on websites" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(calls(fake, "settingsUpdate").map((call) => call.args.patch)).toEqual([
      { offerAutofillSignIn: false },
      { offerAutofillSignIn: true },
    ]);
  });

  it("reads the effective offer preference after a persistence failure", async () => {
    const { fake } = await open();
    const update = fake.handlers.settingsUpdate;
    fake.handlers.settingsUpdate = (args) => {
      if (args.patch.offerAutofillSignIn === false) {
        fake.state.settings.offerAutofillSignIn = false;
        throw apiError("io", "Settings write failed");
      }
      return update(args);
    };
    const user = userEvent.setup();
    const toggle = await screen.findByRole("switch", { name: "Offer to sign in on websites" });
    await user.click(toggle);
    expect(await screen.findByRole("alert")).toBeTruthy();
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(calls(fake, "settingsUpdate").map((call) => call.args.patch)).toEqual([
      { offerAutofillSignIn: false },
      { offerAutofillSignIn: true },
    ]);
  });

  it("browser_pane_windows_rows_and_remove_integration_button_only_on_windows", async () => {
    const { platform } = await import("../../lib/platform.svelte");
    await open({ endpointStore: "dpapi", registrations: [
      { id: "chrome", display: "Google Chrome", state: "ok", manifestPath: null, detail: null },
      { id: "edge", display: "Microsoft Edge", state: "error", manifestPath: null, detail: "registry access denied" },
    ] });
    platform.os = "windows";
    expect(await screen.findByRole("button", { name: "Remove browser integration" })).toBeTruthy();
    expect(within(panel()).getByRole("alert").textContent).toContain("Microsoft Edge: registry access denied");
    platform.os = "macos";
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove browser integration" })).toBeNull());
  });

  it("browser_pane_remove_integration_confirms_first", async () => {
    const { platform } = await import("../../lib/platform.svelte");
    const { fake } = await open();
    platform.os = "windows";
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove browser integration" }));
    expect(calls(fake, "browserUnregisterHost")).toHaveLength(0);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(calls(fake, "browserUnregisterHost")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Remove browser integration" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls(fake, "browserUnregisterHost")).toHaveLength(1));
  });

  it("browser_pane_help_text_names_chrome_and_edge_and_fallback_for_other_chromium_browsers", () => {
    const key = "Chrome and Edge are supported. Chromium is registered when installed. Other Chromium browsers may use these registrations, but support is unverified.";
    for (const catalog of [en, uk, ru]) expect((catalog as Record<string, string>)[key]).toBeTruthy();
  });

  it("browser_pane_names_the_sign_in_providers_and_explains_confirmation", async () => {
    await open();
    expect(await within(panel()).findByText(
      `MyPass remembers whether you last signed in with a passkey, a password, or Google, Apple, Microsoft, Facebook, GitHub or X. ${SIGN_IN_CONFIRMATION}`,
    )).toBeTruthy();
  });

  it("browser_pane_lists_paired_browsers_with_connected_date", async () => {
    await open();
    const row = (await within(panel()).findByText("Chrome (Work)")).closest("li") as HTMLElement;
    expect(within(row).getByText(/^Connected .*2026/)).toBeTruthy();
    expect(within(panel()).getByText("Listening")).toBeTruthy();
  });

  it("an_empty_list_and_a_stopped_bridge_say_so", async () => {
    await open({ listening: false, paired: [] });
    expect(await within(panel()).findByText("Not running")).toBeTruthy();
    expect(within(panel()).getByText("No browsers connected yet")).toBeTruthy();
  });

  it("revoke_requires_confirmation_then_calls_browser_revoke", async () => {
    const user = userEvent.setup();
    const { fake } = await open();
    await user.click(await screen.findByRole("button", { name: "Revoke: Chrome (Work)" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke this browser?" });
    expect(calls(fake, "browserRevoke")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls(fake, "browserRevoke")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Revoke: Chrome (Work)" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls(fake, "browserRevoke").map((c) => c.args.id)).toEqual(["b1"]));
    await waitFor(() => expect(within(panel()).queryByText("Chrome (Work)")).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("status_refreshes_on_bridge_changed_event", async () => {
    const { fake } = await open();
    await within(panel()).findByText("Chrome (Work)");
    fake.state.browser = status({ paired: [{ id: "b2", label: "Edge", createdAt: CONNECTED, diagnostics: null }] });
    await fake.emit("bridgeChangedEvent", null);
    expect(await within(panel()).findByText("Edge")).toBeTruthy();
    expect(within(panel()).queryByText("Chrome (Work)")).toBeNull();
  });

  it("diagnostics_lines_use_localised_catalog_strings_for_each_proxy_state", async () => {
    const expected: Record<string, string> = {
      active: "MyPass was ready to receive passkey requests at the last check.",
      disabled: "MyPass passkeys were turned off at the last check.",
      locked: "Unlock MyPass, then reopen its browser extension.",
      unpaired: "Connect this browser to MyPass again.",
      unavailable: "Open MyPass and reopen its browser extension to check passkeys.",
      "attachment-error": "MyPass could not handle passkeys. Disable other passkey extensions, then check again.",
    };
    expect(Object.keys(expected)).toHaveLength(6);
    const { fake } = await open();
    for (const [proxyState, line] of Object.entries(expected)) {
      fake.state.browser = status({
        paired: [{ id: "b1", label: "Chrome", createdAt: CONNECTED, diagnostics: diagnostics({ proxyState }) }],
      });
      await fake.emit("bridgeChangedEvent", null);
      expect(await within(panel()).findByText(line)).toBeTruthy();
    }
    // The same lines read in the other languages.
    setLanguage("uk");
    expect(await within(panel()).findByText(uk["MyPass could not handle passkeys. Disable other passkey extensions, then check again."] as string)).toBeTruthy();
    setLanguage("ru");
    expect(await within(panel()).findByText(ru["MyPass could not handle passkeys. Disable other passkey extensions, then check again."] as string)).toBeTruthy();
  });

  it("diagnostics_cover_saving_and_manager_lines", async () => {
    await open({
      paired: [
        {
          id: "b1",
          label: "Chrome",
          createdAt: CONNECTED,
          diagnostics: diagnostics({ passwordSavingEnabled: true, enabledManagers: ["Bitwarden", "1Password"] }),
        },
      ],
    });
    expect(await within(panel()).findByText("Browser password saving: on")).toBeTruthy();
    expect(within(panel()).getByText("Enabled managers: Bitwarden, 1Password. Disable them in this browser profile.")).toBeTruthy();
  });

  it("native_host_rows_show_state_chip_and_repair_calls_reinstall", async () => {
    const user = userEvent.setup();
    const { fake } = await open({
      registrations: [
        { id: "chrome", display: "Google Chrome", state: "ok", manifestPath: null, detail: null },
        { id: "edge", display: "Microsoft Edge", state: "missing", manifestPath: null, detail: null },
        { id: "brave", display: "Brave", state: "stale", manifestPath: null, detail: null },
        { id: "arc", display: "Arc", state: "error", manifestPath: null, detail: "x" },
      ],
    });
    await within(panel()).findByText("Google Chrome");
    expect([...panel().querySelectorAll("[data-testid=registration-state]")].map((c) => c.textContent)).toEqual([
      "OK",
      "Missing",
      "Out of date",
      "Error",
    ]);
    fake.state.browserReinstall = [{ id: "edge", display: "Microsoft Edge", state: "ok", manifestPath: null, detail: null }];
    await user.click(screen.getByRole("button", { name: "Repair" }));
    await waitFor(() => expect(calls(fake, "browserReinstallHost")).toHaveLength(1));
    expect(await within(panel()).findByText("Microsoft Edge")).toBeTruthy();
    expect(within(panel()).queryByText("Brave")).toBeNull();
  });

  it("a late repair result cannot replace the registrations after relocking", async () => {
    const user = userEvent.setup();
    const { fake } = await open({ canReinstallHost: true });
    type Registrations = BrowserStatus_Serialize["registrations"];
    let reply!: (registrations: Registrations) => void;
    const pending = new Promise<Registrations>((resolve) => (reply = resolve));
    fake.handlers.browserReinstallHost = () => pending;
    const reinstall = vi.spyOn(api, "browserReinstallHost");
    await user.click(await screen.findByRole("button", { name: "Repair" }));
    const repairing = reinstall.mock.results[0]?.value;
    reinstall.mockRestore();
    expect(repairing).toBeDefined();
    expect(calls(fake, "browserReinstallHost")).toHaveLength(1);

    await act(() => fake.handlers.vaultLock({}));
    await screen.findByTestId("settings-locked");
    fake.state.browser = status({ registrations: [{ id: "chrome", display: "Current registration", state: "ok", manifestPath: null, detail: null }] });
    await act(() => fake.handlers.vaultUnlock({ password: fake.state.masterPassword }));
    await screen.findByText("Current registration");

    await act(async () => {
      reply([{ id: "edge", display: "Old registration", state: "ok", manifestPath: null, detail: null }]);
      await repairing;
    });
    expect(browser.status?.registrations.map((item) => item.display)).toEqual(["Current registration"]);
    expect(screen.queryByText("Old registration")).toBeNull();
    expect(screen.getByText("Current registration")).toBeTruthy();
  });

  it("pairing_store_failure_offers_a_confirmed_reset", async () => {
    const user = userEvent.setup();
    const { fake } = await open({ listening: false, pairingStoreFailed: true });
    expect(await screen.findByText("The list of connected browsers could not be read, so browser integration is not running.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Reset paired browsers" }));
    const dialog = await screen.findByRole("dialog", { name: "Reset paired browsers?" });
    expect(calls(fake, "browserResetPairings")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls(fake, "browserResetPairings")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Reset paired browsers" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(calls(fake, "browserResetPairings")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText(/could not be read/)).toBeNull());
    expect(within(panel()).getByText("Listening")).toBeTruthy();
  });

  it.each([
    ["endpointStoreUnusable", /connection record could not be stored.*permissions of the MyPass data folder/],
    ["listenerUnavailable", /local connection could not be opened/],
    ["workerUnavailable", /background task could not be started/],
  ] as const)("a_failed_start_shows_the_%s_reason_without_the_reset_action", async (reason, message) => {
    await open({ listening: false, startFailure: reason });
    const notice = await screen.findByTestId("start-failure");
    expect(notice.getAttribute("data-reason")).toBe(reason);
    expect(within(notice).getByText(message)).toBeTruthy();
    expect(within(panel()).getByText("Not running")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset paired browsers" })).toBeNull();
  });

  it("a_running_bridge_shows_no_start_failure", async () => {
    await open();
    await within(panel()).findByText("Listening");
    expect(screen.queryByTestId("start-failure")).toBeNull();
  });

  it("the_stored_status_never_keeps_the_pairing_code", async () => {
    await open({ pairing: { code: "654321", browser: "Chrome", expiresAt: Date.now() + 60_000 } });
    await within(panel()).findByText("Chrome (Work)");
    expect(JSON.stringify(browser.status)).not.toContain("654321");
    expect(document.body.textContent).not.toContain("654321");
  });

  it("show_extension_folder_button_calls_command", async () => {
    const user = userEvent.setup();
    const { fake } = await open();
    await user.click(await screen.findByRole("button", { name: "Show extension folder" }));
    expect(calls(fake, "browserShowExtensionFolder")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Connect a browser" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect a browser" });
    await user.click(within(dialog).getByRole("button", { name: "Show extension folder" }));
    expect(calls(fake, "browserShowExtensionFolder")).toHaveLength(2);
  });

  it("browser_pane_has_no_untranslated_text_nodes", () => {
    const files = sourceFiles(["svelte"]).filter((f) =>
      /(settings\/Browser|settings\/BrowserHelpSheet|PairingCodeSheet|ProposalHandler)\.svelte$/.test(f.path),
    );
    expect(files).toHaveLength(4);
    for (const f of files) expect(untranslatedFindings(f.text), f.path).toEqual([]);
  });

  it("browser_pane_passes_axe", async () => {
    await open({
      paired: [{ id: "b1", label: "Chrome", createdAt: CONNECTED, diagnostics: diagnostics() }],
      registrations: [{ id: "chrome", display: "Google Chrome", state: "ok", manifestPath: null, detail: null }],
    });
    await within(panel()).findByText("Chrome");
    await expectNoAxeViolations(panel());
  });

  it("a_failed_status_query_shows_a_retry_not_stale_data", async () => {
    const user = userEvent.setup();
    const { fake } = await open();
    await within(panel()).findByText("Chrome (Work)");
    const real = fake.handlers.browserStatus;
    fake.handlers.browserStatus = () => {
      throw new Error("boom");
    };
    await fake.emit("bridgeChangedEvent", null);
    expect(await within(panel()).findByText("Browser status could not be read.")).toBeTruthy();
    expect(within(panel()).queryByText("Chrome (Work)")).toBeNull();
    fake.handlers.browserStatus = real;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await within(panel()).findByText("Chrome (Work)")).toBeTruthy();
  });

  it("selects_the_browser_pane_on_a_settings_pane_event", async () => {
    const { fake } = await renderSettingsApp({}, { prepare: (f: FakeBackend) => void (f.state.browser = status()) });
    expect(screen.getByRole("tab", { name: "General", selected: true })).toBeTruthy();
    await fake.emit("settingsPaneEvent", { pane: "browser" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Browser", selected: true })).toBeTruthy());
  });
});

describe("settings hash", () => {
  it("a window opened at the settings browser hash starts on the Browser pane", async () => {
    window.location.hash = "#/settings/browser";
    try {
      await renderSettingsApp({}, { pane: "About", prepare: (f: FakeBackend) => void (f.state.browser = status()) });
      expect(screen.getByRole("tab", { name: "Browser", selected: true })).toBeTruthy();
    } finally {
      window.location.hash = "";
    }
  });
});

describe("BrowserHelpSheet", () => {
  const openHelp = async () => {
    const user = userEvent.setup();
    const app = await open();
    await user.click(await screen.findByRole("button", { name: "Connect a browser" }));
    return { ...app, user, dialog: await screen.findByRole("dialog", { name: "Connect a browser" }) };
  };

  it("help_sheet_shows_extension_id_hjijbabodfldconmhdcdphlbgaajkejn_and_three_steps", async () => {
    const { dialog } = await openHelp();
    expect(within(dialog).getByText("hjijbabodfldconmhdcdphlbgaajkejn")).toBeTruthy();
    const steps = within(within(dialog).getByRole("list", { name: "Connect a browser" })).getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(within(dialog).getByText("Browsers must be restarted once after the first launch of MyPass.")).toBeTruthy();
  });

  it("help_sheet_explains_how_to_confirm_a_sign_in_method", async () => {
    const { dialog } = await openHelp();
    expect(within(dialog).getByText(SIGN_IN_CONFIRMATION)).toBeTruthy();
  });

  it("help_sheet_has_other_managers_section_with_chrome_bitwarden_1password_and_proxy_conflict", async () => {
    const { dialog } = await openHelp();
    for (const name of ["Chrome’s own autofill and Google Password Manager", "Bitwarden", "1Password", "iCloud Passwords", "Why passkeys conflict", "Check the result"]) {
      expect(within(dialog).getByRole("heading", { name }), name).toBeTruthy();
    }
    expect(within(dialog).getByText(/webAuthenticationProxy/)).toBeTruthy();
    // Addresses are selectable text, never a clipboard action.
    expect(within(dialog).getByText("chrome://password-manager/settings")).toBeTruthy();
    expect(within(dialog).getByText("chrome://extensions")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Copy address" })).toBeNull();
    const hosts = within(dialog).getAllByRole("link").map((a) => new URL(a.getAttribute("href") ?? "").host);
    expect(new Set(hosts)).toEqual(new Set(["support.google.com", "bitwarden.com", "support.1password.com", "support.apple.com"]));
  });

  it("help_sheet_manager_keys_have_uk_and_ru", () => {
    const keys = Object.keys(en).filter((k) => /Bitwarden|1Password|Why passkeys|webAuthenticationProxy|Extension ID|extension folder|restarted once|Developer mode|extension popup|6-digit/.test(k));
    expect(keys.length).toBeGreaterThanOrEqual(9);
    for (const k of keys) {
      expect((uk as Record<string, string>)[k], `uk ${k}`).toBeTruthy();
      expect((ru as Record<string, string>)[k], `ru ${k}`).toBeTruthy();
    }
  });
});

describe("passkey proxy", () => {
  const toggle = () => screen.getByRole("switch", { name: "Use MyPass for Chrome passkeys" });

  it("settings_passkey_toggle_defaults_on_and_calls_settings_update", async () => {
    const user = userEvent.setup();
    const { fake } = await open();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await user.click(toggle());
    expect(calls(fake, "settingsUpdate").map((c) => c.args.patch)).toEqual([{ passkeyProxyEnabled: false }]);
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
  });

  it("settings_toggle_helper_text_switches_with_state", async () => {
    const user = userEvent.setup();
    await open();
    expect(screen.getByText(/^Reopen the MyPass browser extension to apply this setting/)).toBeTruthy();
    await user.click(toggle());
    await waitFor(() => expect(screen.getByText(/^Turn this on to save and use passkeys in MyPass/)).toBeTruthy());
    expect(screen.queryByText(/^Reopen the MyPass browser extension to apply/)).toBeNull();
  });

  it("settings_toggle_follows_settings_changed_event", async () => {
    const { fake } = await open();
    await fake.changeSettings({ passkeyProxyEnabled: false });
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
    await fake.changeSettings({ passkeyProxyEnabled: true });
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  });
});

describe("folded diagnostics", () => {
  const report = async (over: Partial<BrowserDiagnosticsDto_Serialize>) => {
    await open({ paired: [{ id: "b1", label: "Chrome (Work)", createdAt: CONNECTED, diagnostics: diagnostics(over) }] });
    const summary = await screen.findByText("Last browser check");
    return summary.closest("details") as HTMLDetailsElement;
  };

  it("a_report_with_nothing_to_fix_is_folded", async () => {
    expect((await report({})).open).toBe(false);
  });

  it.each([
    ["an_enabled_manager", { enabledManagers: ["Bitwarden"] }],
    ["an_attachment_error", { proxyState: "attachment-error" }],
    ["a_lost_pairing", { proxyState: "unpaired" }],
  ])("%s_opens_the_report", async (_name, over) => {
    expect((await report(over)).open).toBe(true);
  });

  it("a_failed_registration_is_an_alert_outside_the_fold", async () => {
    await open({ registrations: [{ id: "edge", display: "Microsoft Edge", state: "error", manifestPath: null, detail: "denied" }] });
    const alert = await within(panel()).findByRole("alert");
    expect(alert.textContent).toContain("Microsoft Edge: denied");
    expect(alert.closest("details")).toBeNull();
  });
});
