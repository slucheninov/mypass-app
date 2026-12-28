import { fireEvent, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ICON_PATHS } from "../lib/ui/icons";
import { entries } from "../lib/stores/entries.svelte";
import { session } from "../lib/stores/session.svelte";
import { toasts } from "../lib/stores/toasts.svelte";
import { navigation } from "../lib/stores/navigation.svelte";
import { api } from "../lib/api";
import { FIXTURE_MASTER_PASSWORD, sessionStatus } from "../test/fixtures";
import { apiError } from "../test/fakeBackend";
import { calls, renderMainApp } from "../test/mainApp";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
import { open } from "@tauri-apps/plugin-dialog";

beforeEach(() => {
  vi.mocked(open).mockReset();
});

async function unlocked(opts: Parameters<typeof renderMainApp>[0] = { session: "unlocked" }) {
  const app = await renderMainApp(opts);
  await screen.findByRole("button", { name: "Lock" });
  return app;
}

describe("search", () => {
  it("search_shortcut_mod_f_focuses_field", async () => {
    await unlocked();
    const field = screen.getByRole("searchbox", { name: "Search" });
    expect(field.getAttribute("type")).toBe("search");
    expect(document.activeElement).not.toBe(field);
    await fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(document.activeElement).toBe(field);
    (field as HTMLElement).blur();
    await fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(document.activeElement).toBe(field);
  });

  it("a_plain_f_does_not_steal_focus", async () => {
    await unlocked();
    await fireEvent.keyDown(window, { key: "f" });
    expect(document.activeElement).not.toBe(screen.getByRole("searchbox"));
  });

  it("typing_updates_the_search_text_of_the_list_store", async () => {
    const user = userEvent.setup();
    await unlocked();
    await user.type(screen.getByRole("searchbox"), "git");
    expect(entries.searchText).toBe("git");
  });
});

describe("new entry menu", () => {
  it("the_menu_lists_new_items_the_generator_and_the_imports", async () => {
    const user = userEvent.setup();
    await unlocked();
    await user.click(screen.getByRole("button", { name: "New Entry" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent?.trim())).toEqual([
      "New Login",
      "New Card",
      "New Person",
      "New Address",
      "New Note",
      "New Files item",
      "New Group",
      "Password Generator…",
      "Import CSV…",
      "Open Existing .kdbx…",
    ]);
  });

  it("open_existing_kdbx_flushes_and_locks_then_prompts_for_password", async () => {
    vi.mocked(open).mockResolvedValue("/vaults/Other.kdbx");
    const user = userEvent.setup();
    const { fake } = await unlocked();
    await user.click(screen.getByRole("button", { name: "New Entry" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open Existing .kdbx…" }));
    const dialog = await screen.findByRole("dialog", { name: "Open vault" });
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ filters: [{ name: "KeePass", extensions: ["kdbx"] }] }));
    const order = fake.calls.map((c) => c.command);
    expect(order.indexOf("vaultOpenWarnings")).toBeGreaterThan(-1);
    expect(order.indexOf("vaultLock")).toBeGreaterThan(order.indexOf("vaultOpenWarnings"));
    expect(session.status.state).toBe("locked");
    expect(calls(fake, "vaultOpen")).toHaveLength(0);
    await user.type(within(dialog).getByLabelText("Master password"), FIXTURE_MASTER_PASSWORD);
    await user.click(within(dialog).getByRole("button", { name: "Open" }));
    await waitFor(() => expect(calls(fake, "vaultOpen")).toHaveLength(1));
    expect(calls(fake, "vaultOpen")[0]?.args).toEqual({ path: "/vaults/Other.kdbx", password: FIXTURE_MASTER_PASSWORD });
  });

  it("open_existing_kdbx_dialog_cancel_does_not_lock", async () => {
    vi.mocked(open).mockResolvedValue(null);
    const user = userEvent.setup();
    const { fake } = await unlocked();
    await user.click(screen.getByRole("button", { name: "New Entry" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open Existing .kdbx…" }));
    await waitFor(() => expect(open).toHaveBeenCalled());
    expect(calls(fake, "vaultLock")).toHaveLength(0);
    expect(session.status.state).toBe("unlocked");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("cancelling_the_open_warning_keeps_the_current_vault_unlocked", async () => {
    vi.mocked(open).mockResolvedValue("/vaults/Other.kdbx");
    const user = userEvent.setup();
    const { fake } = await unlocked({ session: "unlocked" });
    fake.state.openWarnings = [{ kind: "oldAppRunning", executable: "MyPass-Swift" }];
    await user.click(screen.getByRole("button", { name: "New Entry" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open Existing .kdbx…" }));
    const warning = await screen.findByRole("dialog");
    await user.click(within(warning).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls(fake, "vaultLock")).toHaveLength(0);
    expect(session.status.state).toBe("unlocked");
  });

  it("import_csv_item_calls_the_wired_flow", async () => {
    // The CSV flow itself arrives with the import task; the shell passes its opener down.
    const user = userEvent.setup();
    await unlocked();
    await user.click(screen.getByRole("button", { name: "New Entry" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import CSV…" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("lock and settings", () => {
  it("lock_button_calls_vault_lock", async () => {
    const user = userEvent.setup();
    const { fake } = await unlocked();
    await user.click(screen.getByRole("button", { name: "Lock" }));
    await waitFor(() => expect(calls(fake, "vaultLock")).toHaveLength(1));
    // The shell gives way to the unlock screen; nothing of the vault stays in the DOM.
    await waitFor(() => expect(screen.queryByTestId("vault-shell")).toBeNull());
    expect(screen.getByLabelText("Master password")).toBeTruthy();
  });

  it("a_failed_lock_shows_a_toast", async () => {
    const user = userEvent.setup();
    const { fake } = await unlocked();
    fake.handlers.vaultLock = () => {
      throw apiError("internal", "disk on fire");
    };
    await user.click(screen.getByRole("button", { name: "Lock" }));
    await waitFor(() => expect(toasts.items).toHaveLength(1));
    expect(session.status.state).toBe("unlocked");
  });

  it("settings_gear_opens_the_settings_window", async () => {
    const user = userEvent.setup();
    const { fake } = await unlocked();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(calls(fake, "appOpenSettings")).toHaveLength(1));
  });
});

describe("a dirty editor and the user-initiated paths that drop it", () => {
  async function dirtyEditor() {
    const user = userEvent.setup();
    const app = await unlocked();
    navigation.openEditor(await api.entryNewModel("login", null));
    await user.type(await screen.findByRole("textbox", { name: "Title" }), "unsaved");
    return { user, ...app };
  }

  it("lock_over_a_dirty_editor_asks_first_and_keep_editing_aborts", async () => {
    const { user, fake } = await dirtyEditor();
    await user.click(screen.getByRole("button", { name: "Lock" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(calls(fake, "vaultLock")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls(fake, "vaultLock")).toHaveLength(0);
    expect(session.status.state).toBe("unlocked");
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("unsaved");
    expect(navigation.editModel).not.toBeNull();
  });

  it("lock_over_a_dirty_editor_locks_after_discard", async () => {
    const { user, fake } = await dirtyEditor();
    await user.click(screen.getByRole("button", { name: "Lock" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(calls(fake, "vaultLock")).toHaveLength(1));
    await waitFor(() => expect(session.status.state).toBe("locked"));
    expect(navigation.editModel).toBeNull();
  });

  it("lock_over_a_clean_editor_does_not_ask", async () => {
    const user = userEvent.setup();
    const { fake } = await unlocked();
    navigation.openEditor(await api.entryNewModel("login", null));
    await screen.findByRole("textbox", { name: "Title" });
    await user.click(screen.getByRole("button", { name: "Lock" }));
    await waitFor(() => expect(calls(fake, "vaultLock")).toHaveLength(1));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
  });

  it("open_existing_over_a_dirty_editor_asks_before_any_dialog_and_keep_editing_aborts", async () => {
    vi.mocked(open).mockResolvedValue("/vaults/Other.kdbx");
    const { user, fake } = await dirtyEditor();
    await user.click(screen.getByRole("button", { name: "New Entry" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open Existing .kdbx…" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(open).not.toHaveBeenCalled();
    expect(calls(fake, "vaultOpenWarnings")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(open).not.toHaveBeenCalled();
    expect(calls(fake, "vaultLock")).toHaveLength(0);
    expect(navigation.editModel).not.toBeNull();
  });

  it("open_existing_over_a_dirty_editor_continues_after_discard", async () => {
    vi.mocked(open).mockResolvedValue("/vaults/Other.kdbx");
    const { user, fake } = await dirtyEditor();
    await user.click(screen.getByRole("button", { name: "New Entry" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open Existing .kdbx…" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("dialog", { name: "Open vault" })).toBeTruthy();
    expect(open).toHaveBeenCalledTimes(1);
    expect(calls(fake, "vaultLock")).toHaveLength(1);
  });

  it("background_locks_never_prompt_and_drop_the_dirty_editor", async () => {
    const { fake } = await dirtyEditor();
    // Idle, sleep, screen-lock, hotkey and tray locks all reach the window as this event.
    await fake.emit("sessionChanged", sessionStatus("locked"));
    await waitFor(() => expect(session.status.state).toBe("locked"));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect(navigation.editModel).toBeNull();
  });

  it("a_background_lock_while_the_prompt_is_open_closes_it_and_aborts_the_action", async () => {
    const { user, fake } = await dirtyEditor();
    await user.click(screen.getByRole("button", { name: "Lock" }));
    await screen.findByRole("dialog", { name: "Discard changes?" });
    await fake.emit("sessionChanged", sessionStatus("locked"));
    await waitFor(() => expect(session.status.state).toBe("locked"));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect(calls(fake, "vaultLock")).toHaveLength(0);
  });
});

describe("save indicator", () => {
  it("save_indicator_states", async () => {
    const { fake } = await unlocked();
    const indicator = screen.getByTestId("save-indicator");
    expect(indicator.textContent?.trim()).toBe("");
    // The entry list rows carry their own badges, so only the indicator is looked at.
    expect(within(indicator).queryByRole("img")).toBeNull();

    await fake.emit("saveStateChanged", { state: "pending", message: null });
    await waitFor(() => expect(within(indicator).getByText("Saving…")).toBeTruthy());

    await fake.emit("saveStateChanged", { state: "failed", message: "disk full" });
    const icon = await within(indicator).findByRole("img", { name: "Saving failed. MyPass will retry." });
    expect(icon.querySelector("path")?.getAttribute("d")).toBe(ICON_PATHS.warning);
    expect(icon.getAttribute("title")).toBe("Saving failed. MyPass will retry.");
    expect(within(indicator).queryByText("Saving…")).toBeNull();

    await fake.emit("saveStateChanged", { state: "idle", message: null });
    await waitFor(() => expect(within(indicator).queryByRole("img")).toBeNull());
    expect(indicator.textContent?.trim()).toBe("");
  });
});

describe("drag region", () => {
  it.each(["macos", "windows", "linux"])("every_pane_header_is_a_drag_region_on_%s", async (os) => {
    const user = userEvent.setup();
    await unlocked({ session: "unlocked", os });
    const headerOf = (pane: string) => document.querySelector(`[data-pane="${pane}"] .pane-header`);
    expect(headerOf("list")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(screen.getByTestId("split-first").querySelector("[data-tauri-drag-region]")).not.toBeNull();
    // The detail pane keeps its strip whether it is empty, shows an entry or edits one.
    expect(headerOf("detail")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    await user.click(await screen.findByRole("option", { name: /GitHub/ }));
    await screen.findByRole("heading", { name: "GitHub" });
    expect(headerOf("detail")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByLabelText("Title");
    expect(headerOf("detail")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    // Controls never drag the window.
    for (const button of screen.getAllByRole("button")) expect(button.hasAttribute("data-tauri-drag-region")).toBe(false);
  });
});
