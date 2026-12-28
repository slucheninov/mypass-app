import { emit, TauriEvent } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { act, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { formatShortcut } from "../lib/shortcuts";
import { toasts } from "../lib/stores/toasts.svelte";
import { expectNoAxeViolations } from "../test/axe";
import { FIXTURE_MASTER_PASSWORD } from "../test/fixtures";
import { calls } from "../test/mainApp";
import { sourceFiles } from "../test/sourceScan";
import { renderTrayPanel } from "../test/trayApp";
import { type FakeBackend } from "../test/fakeBackend";

async function unlockedTray(prepare?: (fake: FakeBackend) => void) {
  const app = await renderTrayPanel({}, prepare);
  await screen.findByRole("menuitem", { name: "Lock" });
  return { ...app, user: userEvent.setup() };
}

const panelSource = sourceFiles(["svelte"]).find((file) => file.path.endsWith("/TrayPanel.svelte"))?.text ?? "";

it("unlocked tray contains only application actions", async () => {
  await renderTrayPanel();
  await screen.findByRole("menuitem", { name: "Lock" });
  const menuLabels = screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"));
  expect(menuLabels).toEqual(["Open MyPass", "Lock", "Settings…", "Quit"]);
  expect(screen.queryByText("Recent")).toBeNull();
});

describe("tray panel, locked", () => {
  it("tray_locked_shows_password_field_and_unlock_calls_vault_unlock", async () => {
    const { fake } = await renderTrayPanel({ session: "locked" });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Master password"), FIXTURE_MASTER_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(calls(fake, "vaultUnlock")).toHaveLength(1));
    expect(calls(fake, "vaultUnlock")[0]?.args).toEqual({ password: FIXTURE_MASTER_PASSWORD });
    expect(await screen.findByRole("menuitem", { name: "Lock" })).toBeTruthy();
  });

  it("a_wrong_password_shows_the_localised_error_and_stays_locked", async () => {
    await renderTrayPanel({ session: "locked" });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Master password"), "nope");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Wrong master password");
    expect(screen.queryByRole("menuitem", { name: "Lock" })).toBeNull();
  });

  it("the_locked_panel_shows_the_main_unlock_card_and_only_settings_and_quit", async () => {
    const { fake } = await renderTrayPanel({ session: "locked" });
    await screen.findByLabelText("Master password");
    const vault = fake.state.session.vaultPath ?? "";
    expect(screen.getByRole("heading", { name: vault.split("/").pop() })).toBeTruthy();
    expect(screen.queryByTestId("vault-status")).toBeNull();
    expect(screen.getByRole("button", { name: "Show password" })).toBeTruthy();
    expect(screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual(["Settings…", "Quit"]);
    expect(screen.queryByRole("menuitem", { name: "Lock" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("menuitem", { name: "Settings…" }));
    await user.click(screen.getByRole("menuitem", { name: "Quit" }));
    await waitFor(() => expect(calls(fake, "appOpenSettings")).toHaveLength(1));
    expect(calls(fake, "appQuit")).toHaveLength(1);
  });

  it("tray_no_vault_shows_no_password_field", async () => {
    const { fake } = await renderTrayPanel({ session: "noVault" });
    expect(await screen.findByText("No vault is open")).toBeTruthy();
    expect(screen.queryByLabelText("Master password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Unlock" })).toBeNull();
    expect(screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual(["Open MyPass", "Settings…", "Quit"]);
    await userEvent.setup().click(screen.getByRole("menuitem", { name: "Open MyPass" }));
    await waitFor(() => expect(calls(fake, "appShowMain")).toHaveLength(1));
  });

  it("hiding_the_window_empties_a_half_typed_password", async () => {
    await renderTrayPanel({ session: "locked" });
    const user = userEvent.setup();
    const field = (await screen.findByLabelText("Master password")) as HTMLInputElement;
    await user.type(field, "half-typed");
    expect((screen.getByRole("button", { name: "Unlock" }) as HTMLButtonElement).disabled).toBe(false);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    try {
      await waitFor(() => expect(field.value).toBe(""));
      expect((screen.getByRole("button", { name: "Unlock" }) as HTMLButtonElement).disabled).toBe(true);
    } finally {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    }
  });

});

describe("tray panel, application actions", () => {
  it("the_panel_has_no_search_field", async () => {
    await unlockedTray();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("the_panel_never_fetches_the_general_entry_list", async () => {
    const { fake } = await unlockedTray();
    expect(calls(fake, "entryList")).toHaveLength(0);
    expect(calls(fake, "sidebarGet")).toHaveLength(0);
  });

  it("tray_lock_button_calls_vault_lock", async () => {
    const { fake, user } = await unlockedTray();
    await user.click(screen.getByRole("menuitem", { name: "Lock" }));
    await waitFor(() => expect(calls(fake, "vaultLock")).toHaveLength(1));
    expect(await screen.findByLabelText("Master password")).toBeTruthy();
  });

  it.each([
    ["macos", "⌘,", "⌘Q"],
    ["windows", "Ctrl+,", "Ctrl+Q"],
  ])("only real shortcuts are shown on %s", async (os, settingsKey, quitKey) => {
    await renderTrayPanel({ os }, (fake) => { fake.state.settings.shortcutLock = ""; });
    expect(screen.getByRole("menuitem", { name: "Lock" }).querySelector(".shortcut")).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Settings…" }).textContent).toContain(settingsKey);
    expect(screen.getByRole("menuitem", { name: "Quit" }).textContent).toContain(quitKey);
  });

  it("arrow keys wrap and Enter activates the highlighted row", async () => {
    const { user, fake } = await unlockedTray();
    await user.keyboard("{ArrowDown}{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: "Quit" }).hasAttribute("data-active")).toBe(true);
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Open MyPass" }).hasAttribute("data-active")).toBe(true);
    await user.keyboard("{Enter}");
    expect(calls(fake, "appShowMain")).toHaveLength(1);
  });

  it("Cmd+, opens settings, Cmd+Q quits and Escape hides", async () => {
    const { user, fake } = await unlockedTray();
    await user.keyboard("{Meta>},{/Meta}{Meta>}q{/Meta}{Escape}");
    expect(calls(fake, "appOpenSettings")).toHaveLength(1);
    expect(calls(fake, "appQuit")).toHaveLength(1);
    expect(calls(fake, "trayPanelHide")).toHaveLength(1);
  });

  it("the panel fits its height and applies the returned material", async () => {
    const { fake } = await unlockedTray((f) => { f.handlers.trayPanelFit = () => "solid"; });
    await waitFor(() => {
      expect(calls(fake, "trayPanelFit")[0]?.args.height).toBeGreaterThan(0);
      expect(document.documentElement.dataset.material).toBe("solid");
    });
  });

  it("the panel uses its native window theme and follows native theme changes", async () => {
    mockWindows("tray-panel");
    const { fake, unmount } = await renderTrayPanel({
      plugins: { "plugin:window|theme": () => "dark" },
    }, (f) => { f.state.settings.theme = "light"; });
    const root = document.documentElement;
    try {
      await waitFor(() => expect(root.dataset.theme).toBe("dark"));
      await act(() => emit(TauriEvent.WINDOW_THEME_CHANGED, "light"));
      expect(root.dataset.theme).toBe("light");
      await act(() => fake.changeSettings({ theme: "dark" }));
      expect(root.dataset.theme).toBe("light");
    } finally {
      unmount();
    }
    expect(root.dataset.theme).toBeUndefined();
  });

  it("the panel uses an opaque solid fallback and the tokens of the main window", () => {
    expect(panelSource).toMatch(/html\[data-material="solid"\][^{]+\{[^}]*background: var\(--popover\);/);
    expect(panelSource).toContain("color: var(--text)");
    // No colour of its own: everything comes from src/app.css.
    expect(panelSource).not.toMatch(/#[0-9a-f]{3,8}\b|\bCanvas|AccentColor|Highlight/);
  });

  it("the_menu_shows_the_configured_global_shortcuts_beside_open_and_lock", async () => {
    await unlockedTray((f) => {
      f.state.settings.shortcutLock = "CommandOrControl+Shift+L";
      f.state.settings.shortcutShow = "";
    });
    const lock = screen.getByRole("menuitem", { name: "Lock" });
    expect(lock.querySelector(".shortcut")?.textContent).toBe(formatShortcut("CommandOrControl+Shift+L", "macos"));
    expect(screen.getByRole("menuitem", { name: "Open MyPass" }).querySelector(".shortcut")).toBeNull();
  });

  it("tray_settings_and_quit_call_their_commands", async () => {
    const { fake, user } = await unlockedTray();
    await user.click(screen.getByRole("menuitem", { name: "Settings…" }));
    await user.click(screen.getByRole("menuitem", { name: "Quit" }));
    await waitFor(() => expect(calls(fake, "appOpenSettings")).toHaveLength(1));
    expect(calls(fake, "appQuit")).toHaveLength(1);
  });

  it("tray_open_mypass_calls_app_show_main_when_unlocked", async () => {
    const { fake, user } = await unlockedTray();
    await user.click(screen.getByRole("menuitem", { name: "Open MyPass" }));
    await waitFor(() => expect(calls(fake, "appShowMain")).toHaveLength(1));
  });

  it("the_update_row_appears_above_open_mypass_and_opens_the_release", async () => {
    const { fake, user } = await unlockedTray();
    const slot = screen.getByTestId("tray-update-row");
    expect(slot.textContent).toBe("");
    expect(slot.children).toHaveLength(0);
    await fake.emit("updateChanged", {
      status: { state: "idle" },
      banner: { version: "10.0.0", url: "https://github.com/release" },
    });
    const row = await within(slot).findByRole("menuitem", { name: "MyPass 10.0.0 available…" });
    await user.click(row);
    expect(calls(fake, "updateOpenRelease")).toHaveLength(1);
    const footerButton = screen.getByRole("menuitem", { name: "Open MyPass" });
    expect(slot.compareDocumentPosition(footerButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("tray panel, hide without visibilitychange", () => {
  it("a_window_blur_empties_a_half_typed_master_password", async () => {
    const user = userEvent.setup();
    await renderTrayPanel({ session: "locked" });
    const input = (await screen.findByLabelText("Master password")) as HTMLInputElement;
    await user.type(input, "half-typed");
    window.dispatchEvent(new Event("blur"));
    await waitFor(() => expect(input.value).toBe(""));
  });
});

describe("tray panel, accessibility and toasts", () => {
  it("tray_application_actions_pass_axe", async () => {
    const { container } = await unlockedTray();
    await expectNoAxeViolations(container);
  });

  it("tray_locked_passes_axe", async () => {
    const { container } = await renderTrayPanel({ session: "locked" });
    await screen.findByLabelText("Master password");
    await expectNoAxeViolations(container);
  });

  it("the_toast_host_is_mounted_in_the_panel", async () => {
    await unlockedTray();
    toasts.push("info", "Hello");
    expect(await screen.findByRole("region", { name: "Notifications" })).toBeTruthy();
    expect((await screen.findAllByRole("status")).some((el) => el.textContent?.includes("Hello"))).toBe(true);
  });

  it("the_panel_does_not_toast_a_failed_save", async () => {
    const { fake } = await unlockedTray();
    await fake.emit("saveStateChanged", { state: "failed", message: "disk is full" });
    await new Promise((r) => setTimeout(r, 50));
    expect(toasts.items).toHaveLength(0);
  });
});
